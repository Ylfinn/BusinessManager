const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const { spawnSync } = require("child_process");

const project = path.resolve(__dirname, "..");
const nativeEngine = process.argv.includes("--engine=native");
if (nativeEngine && !process.versions.electron) {
  const executable = require(path.join(project,"vendor/test-runner/node_modules/electron"));
  const child = spawnSync(executable,[__filename,...process.argv.slice(2)],{cwd:project,env:{...process.env,ELECTRON_RUN_AS_NODE:"1"},stdio:"inherit",windowsHide:true});
  process.exit(child.status ?? 1);
}
const selected = process.argv.find((value) => value.startsWith("--case="))?.slice(7);
const cases = ["history-repair", "history-return-link", "history-money", "R02-R10", "R03", "R04", "R04-paid", "R05", "R06", "R07-full-order", "R07-full-order-components", "R07-periods", "R07-periods-after-return", "R07-periods-multigoods", "R07-periods-deferred-offline", "R07-periods-deferred-wallet", "R07-monthly", "R07-monthly-components", "R07-settled-offline", "R07-settled-wallet", "R07-wallet", "R07-instant", "R07-afterpay", "R07-recovery", "R08", "R16", "R09", "R11", "R12", "R14"];
if (!selected) {
  for (const name of cases) {
    const child = spawnSync(process.execPath, [__filename, "--case=" + name,...(nativeEngine?["--engine=native"]:[])], { cwd: project, env: process.env, stdio: "inherit", windowsHide: true });
    if (child.status !== 0) process.exit(child.status || 1);
  }
  console.log("AUDIT_BUSINESS_REGRESSION_PASS");
} else {
  let fixedNow = "2026-05-15T12:00:00.000Z";
  if (selected.startsWith("R07-full-order") || selected.startsWith("R07-periods")) {
    const RealDate = Date;
    global.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [fixedNow])); }
      static now() { return new RealDate(fixedNow).getTime(); }
    };
  }
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-audit-regression-"));
  process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
  process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = nativeEngine ? "0" : "1";
  const previousLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return { app: { getPath: () => dataRoot } };
    return previousLoad.call(this, request, parent, isMain);
  };
  const store = require("../src/store");
  const { localDateStamp } = require("../src/shared/local-time");
  let SQL, goods, otherGoods, customer;
  const read = (sql, params = []) => {
    const db = new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
    try {
      const statement = db.prepare(sql); statement.bind(params);
      const rows = []; while (statement.step()) rows.push(statement.getAsObject());
      statement.free(); return rows;
    } finally { db.close(); }
  };
  const order = async (quantity = 1) => (await store.mutateDesktopOrderCreateInDatabase({
    customer: customer.name, salesRep: customer.salesRep, date: localDateStamp() + " 10:00:00",
    items: [{ goodsId: goods.id, quantity }], actor: "audit_test"
  })).order;
  (async () => {
    const sqlRoot = path.join(project, "vendor/sqljs/node_modules/sql.js/dist");
    SQL = await require(path.join(sqlRoot, "sql-wasm.js"))({ locateFile: (file) => path.join(sqlRoot, file) });
    const initial = await store.loadState();
    if (nativeEngine) assert.equal(store.databaseEngineStatus().active,"native","Native regression must never silently fall back to SQL.js.");
    initial.goods[0] = { ...initial.goods[0], stock: 1000, originalPrice: 1000, price: 1000, discount: 1 };
    initial.goods[1] = { ...initial.goods[1], stock: 1000, originalPrice: 700, price: 700, discount: 1 };
    if (selected === "R08") {
      initial.goods[0] = { ...initial.goods[0], originalPrice: 500000, price: 500000, customerCommissionRate: 0.05 };
      initial.goods[1] = { ...initial.goods[1], originalPrice: 500000, price: 500000, customerCommissionRate: 0.03 };
    }
    await store.saveState(initial);
    goods = initial.goods[0]; otherGoods = initial.goods[1];
    await store.mutateActionInDatabase("desktop-customer-save", { name: "审查回归客户", salesRep: initial.salesReps[0].name, actor: "audit_test" });
    customer = (await store.loadState()).customers.find((row) => row.name === "审查回归客户");
    if (selected === "history-repair") {
      const created=await order();
      const item=read("SELECT id FROM sales_order_item WHERE order_id=?",[created.id])[0];
      const db=new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
      db.run("UPDATE sales_order_item SET goods_id=NULL WHERE id=?",[item.id]);
      fs.writeFileSync(store.getSqliteStorePath(),Buffer.from(db.export())); db.close();
      await assert.rejects(()=>store.queryDatabaseList({module:"historicalRepairIssues"}),/管理员/);
      const issues=await store.queryDatabaseList({module:"historicalRepairIssues",historyRepairAuthorized:true});
      assert(issues.rows.some((row)=>row.issueKey===`goods-link:${item.id}`));
      const request={issueKey:`goods-link:${item.id}`,historyRepairAuthorized:true,actorUsername:"audit_test"};
      const preview=await store.mutateHistoryRepairInDatabase("desktop-history-repair-preview",request);
      if (!preview.canApply) {
        const detail=(await store.queryDatabaseDetail({module:"historicalRepairRecord",historyRepairAuthorized:true,businessNo:preview.previewId})).row.evidence;
        throw new Error(preview.reason+JSON.stringify({item:detail.item,order:detail.order,goods:detail.goods}));
      }
      await order();
      await assert.rejects(()=>store.mutateHistoryRepairInDatabase("desktop-history-repair-confirm",{...preview,historyRepairAuthorized:true}),/变化/);
      const current=await store.mutateHistoryRepairInDatabase("desktop-history-repair-preview",request);
      await store.mutateHistoryRepairInDatabase("desktop-history-repair-confirm",{...current,historyRepairAuthorized:true,actorUsername:"audit_test"});
      assert.equal(read("SELECT goods_id FROM sales_order_item WHERE id=?",[item.id])[0].goods_id,goods.id);
      const count=read("SELECT COUNT(*) AS n FROM audit_log")[0].n;
      assert((await store.mutateHistoryRepairInDatabase("desktop-history-repair-confirm",{...current,historyRepairAuthorized:true})).alreadyApplied);
      assert.equal(read("SELECT COUNT(*) AS n FROM audit_log")[0].n,count);
    } else if (selected === "history-return-link") {
      const first=await order();
      const second=(await store.mutateDesktopOrderCreateInDatabase({customer:customer.name,salesRep:customer.salesRep,date:localDateStamp(),items:[{goodsId:otherGoods.id,quantity:1}],actor:"audit_test"})).order;
      await store.mutateOrderPaymentInDatabase({orderNo:second.orderNo,parts:{cashAmount:second.payableAmount},collection:true,method:"现金",actor:"audit_test"});
      await store.mutateActionInDatabase("desktop-return-save",{customer:customer.name,salesRep:customer.salesRep,sourceOrderNo:second.orderNo,
        items:[{goodsId:otherGoods.id,sourceOrderLineId:second.items[0].lineId,quantity:1,unitPrice:second.items[0].unitPrice}],actor:"audit_test"});
      const returned=read("SELECT * FROM return_order WHERE source_order_no=?",[second.orderNo])[0];
      const item=read("SELECT * FROM return_order_item WHERE return_id=?",[returned.id])[0];
      const change=(sourceNo,lineId)=>{
        const db=new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
        try {
          const parent=JSON.parse(returned.payload_json),snapshot=JSON.parse(item.payload_json);
          parent.sourceOrderNo=sourceNo;parent.items[0].sourceOrderLineId=lineId;snapshot.sourceOrderLineId=lineId;
          db.run("UPDATE return_order SET source_order_no=?,payload_json=? WHERE id=?",[sourceNo,JSON.stringify(parent),returned.id]);
          db.run("UPDATE return_order_item SET goods_id=NULL,source_order_line_id=?,payload_json=? WHERE id=?",[lineId,JSON.stringify(snapshot),item.id]);
          fs.writeFileSync(store.getSqliteStorePath(),Buffer.from(db.export()));
        } finally {db.close();}
      };
      const preview=()=>store.mutateHistoryRepairInDatabase("desktop-history-repair-preview",{issueKey:`return-goods-link:${item.id}`,historyRepairAuthorized:true,actorUsername:"audit_test"});
      change(second.orderNo,second.items[0].lineId);
      assert((await preview()).canApply,"A consistent original sales line must allow a relation-only repair.");
      change(first.orderNo,first.items[0].lineId);
      assert.equal((await preview()).canApply,false,"Matching return snapshots cannot override a different product on the original sales line.");
      change(first.orderNo,second.items[0].lineId);
      assert.equal((await preview()).canApply,false,"The sales line must belong to the declared original order.");
      change(second.orderNo,second.items[0].lineId);
      const valid=await preview();
      await store.mutateHistoryRepairInDatabase("desktop-history-repair-confirm",{...valid,historyRepairAuthorized:true,actorUsername:"audit_test"});
      assert.equal(read("SELECT goods_id FROM return_order_item WHERE id=?",[item.id])[0].goods_id,otherGoods.id);
    } else if (selected === "R02-R10") {
      const rule = await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-save", { name: "完整备份规则", type: "order_tier", currencyCode: "NGN", basis: "actual_payment", fulfillmentType: "wallet", tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }], actorUsername: "audit_test" });
      await store.mutateCustomerCommissionInDatabase("desktop-commission-adjustment-save", { customerId: customer.id, currencyCode: "USD", amount: -17, period: localDateStamp().slice(0, 7), reason: "完整备份", actorUsername: "audit_test" });
      const account = (await store.mutateFinanceInDatabase("desktop-finance-account-save", { name: "备份收款账户", accountType: "cash", currency: "NGN", openingDate: localDateStamp(), openingBalance: 0, actorUsername: "audit_test" })).account;
      await store.mutateFinanceInDatabase("desktop-finance-link-toggle", { enabled: 1, defaultCurrency: "NGN", actorUsername: "audit_test" });
      const created = await order();
      await store.mutateOrderPaymentInDatabase({ orderNo: created.orderNo, parts: { cashAmount: 1000 }, collection: true, method: "现金", financeAllocations: [{ accountId: account.id, amount: 1000 }], actor: "audit_test" });
      const backup = JSON.parse(JSON.stringify(await store.queryBusinessBackupSnapshot()));
      assert.equal(backup.schemaVersion, 8);
      assert.equal(backup.snapshot.amountFormatVersion, 1, "format 8 container does not imply minor-unit activation");
      assert.equal(backup.data, undefined, "Old clients must not find a legacy data container.");
      assert((await store.queryBusinessBackupInfo(backup.snapshot)).modules.commission.complete);
      const before = read("SELECT * FROM order_payment_tender WHERE order_no = ?", [created.orderNo]);
      assert(before[0].finance_account_id && before[0].finance_transaction_id);
      await store.importStateAndAiSnapshot(backup.snapshot.data, null, null, backup.snapshot);
      assert.deepEqual(read("SELECT * FROM order_payment_tender WHERE order_no = ?", [created.orderNo]), before);
      assert.equal(read("SELECT recovery_balance FROM customer_commission_account WHERE customer_id = ? AND currency_code = 'USD'", [customer.id])[0].recovery_balance, 17);
      assert(read("SELECT id FROM commission_rule_version WHERE id = ?", [rule.versionId]).length);
      await assert.rejects(() => store.importStateAndAiSnapshot(backup.snapshot.data), (error) => error.code === "LEGACY_BACKUP_REQUIRES_ISOLATION");
      const invalid = structuredClone(backup.snapshot);
      invalid.modules.business.tables.order_payment_tender[0].finance_account_id = 999999;
      const { checksum } = require("../src/store/business-backup");
      invalid.modules.business.checksum = checksum(invalid.modules.business.tables);
      const { checksum: ignored, ...rest } = invalid; invalid.checksum = checksum(rest);
      await assert.rejects(() => store.importStateAndAiSnapshot(invalid.data, null, null, invalid), /关联/);
      assert.deepEqual(read("SELECT * FROM order_payment_tender WHERE order_no = ?", [created.orderNo]), before);
      const invalidMoney=structuredClone(backup.snapshot);
      invalidMoney.modules.finance.tables.finance_transaction[0].amount=1;
      invalidMoney.modules.finance.checksum=checksum(invalidMoney.modules.finance.tables);
      const {checksum:oldMoneyChecksum,...moneyContent}=invalidMoney;invalidMoney.checksum=checksum(moneyContent);
      await assert.rejects(()=>store.queryBusinessBackupInfo(invalidMoney),/金额|100|精度|步长/,"New backup previews must preserve the existing currency precision validation.");
      await assert.rejects(()=>store.importStateAndAiSnapshot(invalidMoney.data,null,null,invalidMoney),/金额|100|精度|步长/);
      assert.deepEqual(read("SELECT * FROM order_payment_tender WHERE order_no = ?", [created.orderNo]), before);
      assert.deepEqual(read("PRAGMA foreign_key_check"), []);
    } else if (selected === "R03") {
      const before = read("SELECT id FROM sales_order_item WHERE goods_id = ?", [goods.id]);
      const created = await order();
      const after = read("SELECT id FROM sales_order_item WHERE goods_id = ?", [goods.id]);
      assert.equal(after.length, before.length + 1, "Creating an order must preserve both historical and new goods references.");
      assert.equal(read("SELECT goods_id FROM sales_order_item WHERE order_id = ?", [created.id])[0].goods_id, goods.id);
      await store.mutateDesktopOrderSaveInDatabase({ id: created.id, orderNo: created.orderNo, customer: customer.name, salesRep: customer.salesRep,
        date: created.date, items: [{ goodsId: goods.id, quantity: 2 }], actor: "audit_test" });
      assert.equal(read("SELECT COUNT(*) AS n FROM sales_order_item WHERE goods_id = ?", [goods.id])[0].n, before.length + 1);
    } else if (selected === "R04") {
      await store.mutateCustomerCommissionInDatabase("desktop-commission-adjustment-save", { customerId: customer.id, currencyCode: "USD", amount: -17,
        period: localDateStamp().slice(0, 7), reason: "审查回归", actorUsername: "audit_test" });
      const created = await order();
      const before = read("SELECT currency_code,available_balance,recovery_balance FROM customer_commission_account WHERE customer_id = ? ORDER BY currency_code", [customer.id]);
      await store.mutateDesktopOrderDeleteInDatabase({ orderNo: created.orderNo, reason: "审查回归", actor: "audit_test" });
      assert.deepEqual(read("SELECT currency_code,available_balance,recovery_balance FROM customer_commission_account WHERE customer_id = ? ORDER BY currency_code", [customer.id]), before,
        "Deleting an unpaid order must not remove or change any currency account.");
      await store.mutateDesktopOrderRestoreInDatabase({ orderNo: created.orderNo, reason: "审查恢复", actor: "audit_test" });
      assert.deepEqual(read("SELECT currency_code,available_balance,recovery_balance FROM customer_commission_account WHERE customer_id = ? ORDER BY currency_code", [customer.id]), before);
    } else if (selected === "R04-paid") {
      const effectiveFrom = require("../src/shared/customer-commission").businessDate(new Date(), "Africa/Lagos");
      const rule = await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-save", { name: "删除恢复钱包规则", type: "order_tier", currencyCode: "NGN",
        basis: "actual_payment", tierAlgorithm: "volume", fulfillmentType: "wallet", tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5 }], actorUsername: "audit_test" });
      await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-activate", { versionId: rule.versionId, effectiveFrom, reason: "回归", actorUsername: "audit_test" });
      await store.mutateCustomerCommissionInDatabase("desktop-commission-assignment-save", { versionId: rule.versionId, scopeType: "customer", customerId: customer.id, effectiveFrom, reason: "回归", actorUsername: "audit_test" });
      const created = await order(3);
      await store.mutateOrderPaymentInDatabase({ orderNo: created.orderNo, parts: { cashAmount: 3000 }, collection: true, method: "现金", actor: "audit_test" });
      const balances = () => read("SELECT available_balance,recovery_balance FROM customer_commission_account WHERE customer_id = ? AND currency_code = 'NGN'", [customer.id])[0];
      assert.deepEqual(balances(), { available_balance: 200, recovery_balance: 0 });
      for (let index = 0; index < 2; index++) {
        await store.mutateDesktopOrderDeleteInDatabase({ orderNo: created.orderNo, reason: "回归删除", time: "2026-07-01 10:00:00", actor: "audit_test" });
        assert.deepEqual(balances(), { available_balance: 0, recovery_balance: 0 });
        await assert.rejects(() => store.mutateDesktopOrderDeleteInDatabase({ orderNo: created.orderNo, reason: "重复删除", actor: "audit_test" }));
        assert.deepEqual(balances(), { available_balance: 0, recovery_balance: 0 });
        await store.mutateDesktopOrderRestoreInDatabase({ orderNo: created.orderNo, reason: "回归恢复", time: "2026-07-01 10:00:00", actor: "audit_test" });
        assert.deepEqual(balances(), { available_balance: 200, recovery_balance: 0 });
      }
      assert.equal(read("SELECT SUM(earned_amount) AS n FROM customer_commission_ledger WHERE customer_id = ?", [customer.id])[0].n, 200);
      assert.equal(read("SELECT COUNT(*) AS n FROM financial_adjustment WHERE order_no = ?", [created.orderNo])[0].n, 4, "Distinct lifecycle transitions in the same second need distinct immutable adjustments.");
    } else if (selected.startsWith("R07-full-order") || selected.startsWith("R07-periods")) {
      const full = selected.startsWith("R07-full-order"), components = selected.endsWith("components"), deferred = selected.includes("deferred");
      const beforeReturn = selected.endsWith("after-return");
      const multiGoods = selected.endsWith("multigoods");
      await store.mutateActionInDatabase("desktop-goods-save",{...goods,price:100000,originalPrice:100000,actor:"audit_test"});
      if(multiGoods)await store.mutateActionInDatabase("desktop-goods-save",{...otherGoods,price:100000,originalPrice:100000,actor:"audit_test"});
      const rule=await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-save",{name:"跨期与全单计佣回归",type:"monthly_tier",currencyCode:"NGN",
        basis:full?"full_order_first_positive_payment":"actual_payment",fulfillmentType:deferred?"monthly":"wallet",tierAlgorithm:"volume",
        tiers:[{minAmount:0,maxAmount:1000000,ratePercent:3},{minAmount:1000000,maxAmount:null,ratePercent:5}],
        components:components?[{type:"per_order",amount:10000}]:[],actorUsername:"audit_test"});
      for (const action of ["desktop-commission-rule-activate","desktop-commission-assignment-save"]) await store.mutateCustomerCommissionInDatabase(action,{versionId:rule.versionId,
        scopeType:"customer",customerId:customer.id,effectiveFrom:"2026-06-01",reason:"回归",actorUsername:"audit_test"});
      fixedNow="2026-06-15T12:00:00.000Z";
      const a=multiGoods?(await store.mutateDesktopOrderCreateInDatabase({customer:customer.name,salesRep:customer.salesRep,date:localDateStamp(),
        items:[{goodsId:goods.id,quantity:6},{goodsId:otherGoods.id,quantity:6}],actor:"audit_test"})).order:await order(full?6:12), b=await order(5);
      const collect=(source,amount)=>store.mutateOrderPaymentInDatabase({orderNo:source.orderNo,parts:{cashAmount:amount},collection:true,method:"现金",actor:"audit_test"});
      const earned=()=>read("SELECT COALESCE(SUM(earned_amount),0) n FROM customer_commission_ledger WHERE customer_id=?",[customer.id])[0].n;
      const balances=()=>read("SELECT available_balance,recovery_balance FROM customer_commission_account WHERE customer_id=? AND currency_code='NGN'",[customer.id])[0];
      const saveReturn=(quantity,previous)=>store.mutateActionInDatabase("desktop-return-save",{id:previous?.id,returnNo:previous?.returnNo,
        sourceOrderNo:a.orderNo,customer:customer.name,salesRep:customer.salesRep,
        items:multiGoods?a.items.map(line=>({goodsId:line.goodsId,sourceOrderLineId:line.lineId,quantity:quantity/2,unitPrice:100000}))
          :[{goodsId:goods.id,sourceOrderLineId:a.items[0].lineId,quantity,unitPrice:100000}],actor:"audit_test"});
      await collect(a,0);assert.equal(earned(),0);
      await collect(a,full?100000:600000);assert.equal(earned(),components?28000:18000);
      if(full) {
        const repeated=await collect(a,100000);assert.equal(repeated.paymentRecord.commissionEarned,0);
        const allocations=read("SELECT commission_earned,commission_base FROM order_payment_item_allocation WHERE payment_id=(SELECT MAX(id) FROM order_payment WHERE order_id=?)",[a.id]);
        assert(allocations.every(row=>row.commission_earned===0 && row.commission_base===0),"A later full-order collection must clear legacy product-rate defaults on every new allocation.");
      }
      await collect(b,full?100000:500000);assert.equal(earned(),components?75000:55000);
      if(full) {
        const returned=await saveReturn(6);
        assert.equal(returned.commissionReturn.amount,components?50000:40000);
        assert.equal(earned(),components?25000:15000);
      } else {
        let returned;
        if(beforeReturn){
          returned=(await saveReturn(6)).row;
          assert.equal(returned.receivableReduction,600000);assert.equal(returned.deductionAmount,0);
          assert.equal(earned(),55000,'Returning only the uncollected balance must preserve the original earned commission.');
        }
        fixedNow="2026-07-15T12:00:00.000Z";
        await store.mutateCustomerCommissionInDatabase("desktop-commission-period-generate",{period:"2026-06",actorUsername:"audit_test"});
        await store.mutateCustomerCommissionInDatabase("desktop-commission-period-review",{period:"2026-06",reason:"回归",actorUsername:"audit_test"});
        for(const row of read("SELECT id FROM customer_commission_payable WHERE customer_id=? AND status='reviewed'",[customer.id]))await store.mutateCustomerCommissionInDatabase("desktop-commission-payable-settle",{
          payableId:row.id,settlementType:selected.endsWith("wallet")?"wallet_credited":"offline_paid",paymentChannel:"external",externalPaymentReference:"audit-only",reason:"回归",actorUsername:"audit_test"});
        await store.mutateCustomerCommissionInDatabase("desktop-commission-period-close",{period:"2026-06",reason:"回归",actorUsername:"audit_test"});
        const closed=read("SELECT * FROM customer_commission_ledger WHERE customer_id=? AND period='2026-06' ORDER BY id",[customer.id]);
        if(beforeReturn){
          const beforeRejectedCollection=await store.queryBusinessBackupSnapshot();
          await assert.rejects(collect(a,600000),/超|欠款|应付|剩余/);
          assert.deepEqual((await store.queryBusinessBackupSnapshot()).snapshot.modules,beforeRejectedCollection.snapshot.modules,'A collection above the remaining debt must not change business or commission tables.');
          await store.mutateActionInDatabase('desktop-return-delete',{id:returned.id,returnNo:returned.returnNo,actor:'audit_test'});
          assert.equal(earned(),55000,'Restoring unpaid receivables does not create collected commission.');
          assert.equal(read('SELECT arrears_amount FROM sales_order WHERE id=?',[a.id])[0].arrears_amount,600000);
          returned=null;
        }
        const next=await collect(a,600000);
        assert.equal(earned(),73000,"Later-period collection must follow the actual retained payment and original rule snapshots.");
        if(!returned)returned=(await saveReturn(6)).row;
        assert.equal(earned(),33000);
        const count=read("SELECT COUNT(*) n FROM customer_commission_ledger")[0].n;
        await saveReturn(6,returned);assert.equal(read("SELECT COUNT(*) n FROM customer_commission_ledger")[0].n,count);
        await saveReturn(12,returned);assert.equal(earned(),15000,"Full return removes 40000 from June and 18000 from July.");
        if(deferred)assert.deepEqual(balances(),{available_balance:selected.endsWith("wallet")?55000:0,recovery_balance:40000});
        else assert.deepEqual(balances(),{available_balance:15000,recovery_balance:0});
        const restored=await store.mutateActionInDatabase("desktop-return-delete",{id:returned.id,returnNo:returned.returnNo,actor:"audit_test"});
        assert.equal(earned(),73000);assert.equal(restored.commissionReturn.amount,-58000);
        assert.equal(balances().recovery_balance,0);
        assert.deepEqual(read("SELECT * FROM customer_commission_ledger WHERE customer_id=? AND period='2026-06' ORDER BY id",[customer.id]),closed,"A closed source month must remain unchanged.");
        assert.equal(read("SELECT COALESCE(SUM(base_amount),0) n FROM customer_commission_ledger WHERE customer_id=? AND period='2026-07'",[customer.id])[0].n,600000);
      }
      assert.deepEqual(read("PRAGMA foreign_key_check"),[]);
    } else if (selected.startsWith("R07-monthly") || selected.startsWith("R07-settled")) {
      const monthly=selected.startsWith("R07-monthly"),components=selected.endsWith("components");
      const effectiveFrom=monthly ? require("../src/shared/customer-commission").nextNaturalMonth(localDateStamp().slice(0,7))+"-01" : localDateStamp();
      const rule=await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-save",{name:"月结及累计边界",type:monthly?"monthly_tier":"order_tier",currencyCode:"NGN",basis:"actual_payment",fulfillmentType:monthly?"wallet":"monthly",
        tiers:monthly?[{minAmount:0,maxAmount:1000000,ratePercent:3},{minAmount:1000000,maxAmount:null,ratePercent:5}]:[{minAmount:0,maxAmount:null,ratePercent:5}],
        components:components?[{type:"percentage",ratePercent:5},{type:"per_order",amount:10000}]:[],actorUsername:"audit_test"});
      await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-activate",{versionId:rule.versionId,effectiveFrom,reason:"回归",actorUsername:"audit_test"});
      await store.mutateCustomerCommissionInDatabase("desktop-commission-assignment-save",{versionId:rule.versionId,scopeType:"customer",customerId:customer.id,effectiveFrom,reason:"回归",actorUsername:"audit_test"});
      const collect=(o,amount)=>store.mutateOrderPaymentInDatabase({orderNo:o.orderNo,parts:{cashAmount:amount},collection:true,method:"现金",actor:"audit_test"});
      const balances=()=>read("SELECT available_balance,recovery_balance FROM customer_commission_account WHERE customer_id=? AND currency_code='NGN'",[customer.id])[0];
      const closePeriod=async(period,wallet)=>{
        const [year,month]=period.split("-").map(Number);
        await store.mutateCustomerCommissionInDatabase("desktop-commission-period-generate",{period,testNow:new Date(Date.UTC(year,month,2,12)).toISOString(),actorUsername:"audit_test"});
        await store.mutateCustomerCommissionInDatabase("desktop-commission-period-review",{period,reason:"回归",actorUsername:"audit_test"});
        for(const payable of read("SELECT id FROM customer_commission_payable WHERE customer_id=? AND status='reviewed'",[customer.id]))await store.mutateCustomerCommissionInDatabase("desktop-commission-payable-settle",{payableId:payable.id,settlementType:wallet?"wallet_credited":"offline_paid",paymentChannel:"external",externalPaymentReference:"audit-only",reason:"回归",actorUsername:"audit_test"});
        await store.mutateCustomerCommissionInDatabase("desktop-commission-period-close",{period,reason:"回归",actorUsername:"audit_test"});
      };
      let source;
      if(monthly){
        const createMonthlyOrder=async()=> (await store.mutateDesktopOrderCreateInDatabase({customer:customer.name,salesRep:customer.salesRep,date:effectiveFrom,items:[{goodsId:goods.id,quantity:1}],actor:"audit_test"})).order;
        let current=(await store.loadState()).goods.find(row=>row.id===goods.id);
        await store.mutateActionInDatabase("desktop-goods-save",{...current,price:600000,originalPrice:600000,actor:"audit_test"});
        source=await createMonthlyOrder();await collect(source,600000);
        current=(await store.loadState()).goods.find(row=>row.id===goods.id);
        await store.mutateActionInDatabase("desktop-goods-save",{...current,price:500000,originalPrice:500000,actor:"audit_test"});
        const second=await createMonthlyOrder();await collect(second,500000);
      } else {source=await order(3);await collect(source,3000);}
      const payload={sourceOrderNo:source.orderNo,customer:customer.name,salesRep:customer.salesRep,
        items:[{goodsId:goods.id,sourceOrderLineId:source.items[0].lineId,quantity:1,unitPrice:source.items[0].unitPrice}],actor:"audit_test"};
      const period=read("SELECT period FROM customer_commission_ledger WHERE order_id=? ORDER BY id LIMIT 1",[source.id])[0].period;
      if(!monthly)await closePeriod(period,selected.endsWith("wallet"));
      const before=balances();
      const returned=await store.mutateActionInDatabase("desktop-return-save",payload);
      if(monthly){
        const expected=components?80000:40000;
        assert.equal(returned.commissionReturn.amount,expected);
        assert.equal(returned.row.commissionReversal,returned.row.commissionWalletCreditReversal);
        const count=read("SELECT COUNT(*) AS n FROM customer_commission_ledger")[0].n;
        const unchanged=await store.mutateActionInDatabase("desktop-return-save",{...payload,id:returned.row.id,returnNo:returned.row.returnNo});
        assert.equal(unchanged.row.commissionReversal,expected);
        assert.equal(read("SELECT COUNT(*) AS n FROM customer_commission_ledger")[0].n,count);
        await closePeriod(period,true);
      } else assert.equal(balances().recovery_balance,100);
      const restored=await store.mutateActionInDatabase("desktop-return-delete",{id:returned.row.id,returnNo:returned.row.returnNo,actor:"audit_test"});
      assert.deepEqual(balances(),before);
      const event=read("SELECT base_amount,deferred_amount FROM customer_commission_ledger WHERE event_key=?",[restored.commissionReturn.eventKey])[0];
      assert.deepEqual(event,{base_amount:0,deferred_amount:0},"Restoring a settled reversal must not duplicate the base or deferred payable in the new period.");
    } else if (selected.startsWith("R07") || selected === "R08" || selected === "history-money") {
      const effectiveFrom = localDateStamp();
      const instant = selected === "R07-instant";
      const rule = await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-save", { name: "累计冲销回归", type: selected === "R08" ? "product_rate" : "order_tier", currencyCode: "NGN",
        basis: instant ? "full_order_first_positive_payment" : "actual_payment", fulfillmentType: instant ? "instant_deduction" : "wallet",
        tiers: selected === "R08" ? [] : [{ minAmount: 0, maxAmount: null, ratePercent: 5 }], actorUsername: "audit_test" });
      await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-activate", { versionId: rule.versionId, effectiveFrom, reason: "回归", actorUsername: "audit_test" });
      await store.mutateCustomerCommissionInDatabase("desktop-commission-assignment-save", { versionId: rule.versionId, scopeType: "customer", customerId: customer.id, effectiveFrom, reason: "回归", actorUsername: "audit_test" });
      if (selected === "R07-recovery") await store.mutateCustomerCommissionInDatabase("desktop-commission-adjustment-save", { customerId: customer.id, currencyCode: "NGN", amount: -200, period: effectiveFrom.slice(0, 7), reason: "回归追偿", actorUsername: "audit_test" });
      const created = selected === "R08" ? (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, salesRep: customer.salesRep, date: effectiveFrom,
        items: [{ goodsId: goods.id, quantity: 1 }, { goodsId: otherGoods.id, quantity: 1 }], actor: "audit_test" })).order : await order(3);
      const collect = (amount) => store.mutateOrderPaymentInDatabase({ orderNo: created.orderNo, parts: { cashAmount: amount }, collection: true, method: "现金", actor: "audit_test" });
      const returnOne = (quantity = 1, previous = null) => store.mutateActionInDatabase("desktop-return-save", { ...(previous ? { id: previous.id, returnNo: previous.returnNo } : {}),
        sourceOrderNo: created.orderNo, customer: customer.name, salesRep: customer.salesRep, items: [{ goodsId: goods.id, sourceOrderLineId: created.items.find((line) => line.goodsId === goods.id).lineId, quantity,
          size: goods.size, color: goods.color, unitPrice: goods.price }], actor: "audit_test" });
      const balances = () => read("SELECT available_balance,recovery_balance FROM customer_commission_account WHERE customer_id = ? AND currency_code = 'NGN'", [customer.id])[0];
      if (selected === "R08") {
        await collect(1000000);
        const allocations = read("SELECT goods_id,commission_earned FROM order_payment_item_allocation WHERE order_no = ? ORDER BY commission_earned DESC", [created.orderNo]);
        assert.deepEqual(allocations, [{ goods_id: goods.id, commission_earned: 25000 }, { goods_id: otherGoods.id, commission_earned: 15000 }]);
        await returnOne();
        assert.deepEqual(balances(), { available_balance: 15000, recovery_balance: 0 });
      } else if (selected === "R07-afterpay") {
        await collect(1000);
        const returned = (await returnOne()).row;
        assert.equal(returned.receivableReduction,1000);assert.equal(returned.deductionAmount,0);
        await collect(1000);
        assert.deepEqual(balances(), { available_balance: 100, recovery_balance: 0 }, "Later collections must reconcile the quantity already returned.");
        await store.mutateActionInDatabase("desktop-return-delete", { id: returned.id, returnNo: returned.returnNo, actor: "audit_test" });
        assert.deepEqual(balances(), { available_balance: 100, recovery_balance: 0 }, 'Restoring unpaid receivables must not create commission.');
        assert.equal(read('SELECT arrears_amount FROM sales_order WHERE id=?',[created.id])[0].arrears_amount,1000);
        await collect(1000);
        assert.deepEqual(balances(), { available_balance: 200, recovery_balance: 0 });
      } else {
        await collect(instant ? 2800 : 3000);
        const returns = [];
        for (let i = 0; i < 3; i++) returns.push((await returnOne()).row);
        if (selected === "history-money") {
          const db=new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
          db.run("DELETE FROM commission_return_state WHERE order_id=?",[created.id]);
          for (let index=0;index<returns.length;index++) {
            const record=returns[index];
            record.commissionAlgorithmVersion=1;
            record.commissionReversal=100;record.commissionWalletCreditReversal=100;
            record.commissionWalletBalanceDebit=index<2?100:0;record.commissionRecovery=index===2?100:0;
            record.items[0].commissionReversal=100;record.items[0].originalCommissionEarned=100;
            record.items[0].commissionSnapshot.earned=100;record.items[0].commissionSnapshot.walletCredit=100;
            db.run("UPDATE return_order SET commission_reversal=100,commission_recovery=?,payload_json=? WHERE id=?",[record.commissionRecovery,JSON.stringify(record),record.id]);
            db.run("UPDATE return_order_item SET commission_reversal=100,commission_snapshot_json=? WHERE return_id=?",[JSON.stringify(record.items[0].commissionSnapshot),record.id]);
            db.run("UPDATE customer_commission_ledger SET earned_amount=-100,wallet_amount=-100,balance_delta=?,recovery_amount=?,recovery_delta=? WHERE return_id=?",[index<2?-100:0,index===2?100:0,index===2?100:0,record.id]);
          }
          db.run("UPDATE customer_commission_account SET recovery_balance=100 WHERE customer_id=? AND currency_code='NGN'",[customer.id]);
          fs.writeFileSync(store.getSqliteStorePath(),Buffer.from(db.export()));db.close();
          const preview=await store.mutateHistoryRepairInDatabase("desktop-history-repair-preview",{issueKey:`return-commission:${created.id}`,historyRepairAuthorized:true,actorUsername:"audit_test"});
          assert(preview.canApply,preview.reason);
          assert.equal(preview.proposal.earnedDelta,100);
          assert.deepEqual(balances(),{available_balance:0,recovery_balance:100},"Preview must not change money.");
          await assert.rejects(()=>store.mutateHistoryRepairInDatabase("desktop-history-repair-confirm",{...preview,historyRepairAuthorized:true}),/确认/);
          await store.mutateHistoryRepairInDatabase("desktop-history-repair-confirm",{...preview,historyRepairAuthorized:true,confirmAmounts:true,actorUsername:"audit_test"});
          assert.equal(read("SELECT SUM(commission_reversal) AS n FROM return_order WHERE source_order_no=?",[created.orderNo])[0].n,300,"Historical document snapshots must remain unchanged.");
          const ledgerCount=read("SELECT COUNT(*) AS n FROM customer_commission_ledger")[0].n;
          await store.mutateHistoryRepairInDatabase("desktop-history-repair-confirm",{...preview,historyRepairAuthorized:true,confirmAmounts:true});
          assert.equal(read("SELECT COUNT(*) AS n FROM customer_commission_ledger")[0].n,ledgerCount);
        }
        assert.equal(read("SELECT SUM(earned_amount) AS n FROM customer_commission_ledger WHERE order_id = ?", [created.id])[0].n, 0, "Full cumulative return must reverse exactly the original 200.");
        assert.deepEqual(balances(), { available_balance: 0, recovery_balance: selected === "R07-recovery" ? 200 : 0 });
        if (instant) assert.equal((await store.loadState()).customers.find((row) => row.id === customer.id).returnBalance, 2800);
        await store.mutateActionInDatabase("desktop-return-delete", { id: returns[1].id, returnNo: returns[1].returnNo, actor: "audit_test" });
        assert.equal(read("SELECT SUM(earned_amount) AS n FROM customer_commission_ledger WHERE order_id = ?", [created.id])[0].n, 100, "Deleting the zero-share middle return still restores the cumulative rounding delta.");
        if (instant) assert.equal((await store.loadState()).customers.find((row) => row.id === customer.id).returnBalance, 1900);
        else assert.deepEqual(balances(), { available_balance: selected === "R07-recovery" ? 0 : 100, recovery_balance: selected === "R07-recovery" ? 100 : 0 });
        await returnOne(2, returns[0]);
        assert.equal(read("SELECT SUM(earned_amount) AS n FROM customer_commission_ledger WHERE order_id = ?", [created.id])[0].n, 0);
        assert.deepEqual(balances(), { available_balance: 0, recovery_balance: selected === "R07-recovery" ? 200 : 0 });
      }
    } else if (["R05", "R06", "R16"].includes(selected)) {
      const actor = { type: "customer", id: customer.id, name: customer.name, displayName: customer.name };
      const identity = { receiverId: "receiver-audit-test", ledgerIdentity: (await store.loadState()).settings.mobileLedgerIdentity };
      const createForActor = (value) => store.mutateMobileOrderCreateInDatabase(actor, { ...identity, ...value }, identity);
      const payload = { clientOrderId: "audit-mobile-submission", submissionProtocol: 4,customerId:customer.id,confirmedCurrency:"NGN",confirmedTotal:goods.price, items: [{ goodsId: goods.id, quantity: 1,confirmedUnitPrice:goods.price }] };
      if (selected === "R06") {
        const today = localDateStamp();
        const tomorrow = new Date(); tomorrow.setMonth(tomorrow.getMonth() + 1);
        const { businessDate } = require("../src/shared/customer-commission");
        // Rule effective dates belong to the configured business timezone;
        // mobile's saved local timestamp is separately checked below.
        for (const [rate, effectiveFrom] of [[5, businessDate(new Date(), "Africa/Lagos")], [8, businessDate(tomorrow, "Africa/Lagos")]]) {
          const rule = await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-save", { name: `移动规则 ${rate}`, type: "order_tier", currencyCode: "NGN", basis: "actual_payment", fulfillmentType: "wallet", tiers: [{ minAmount: 0, maxAmount: null, ratePercent: rate }], actorUsername: "audit_test" });
          await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-activate", { versionId: rule.versionId, effectiveFrom, reason: "回归", actorUsername: "audit_test" });
          await store.mutateCustomerCommissionInDatabase("desktop-commission-assignment-save", { versionId: rule.versionId, scopeType: "customer", customerId: customer.id, effectiveFrom, reason: "回归", actorUsername: "audit_test" });
          if (rate === 5) payload.expectedVersion = rule.versionId;
        }
        for (const supplied of [undefined, localDateStamp(tomorrow)]) {
          const result = await createForActor({ ...payload, date: supplied, clientOrderId: payload.clientOrderId + String(supplied) });
          assert.equal(result.order.commissionRuleVersionId, payload.expectedVersion);
          assert.equal(result.order.date.slice(0, 10), today);
        }
      } else if (selected === "R16") {
        const result = await createForActor({ ...payload, actorId: 1, actorUsername: "forged-admin", actorNickname: "伪造管理员" });
        const audit = read("SELECT actor,payload_json FROM audit_log WHERE id = ?", [result.auditLogIds[0]])[0];
        assert.equal(audit.actor, `customer:${customer.name}`);
        assert(!audit.payload_json.includes("forged-admin"));
        assert.equal(JSON.parse(audit.payload_json).actorId || null, null, "Customer ID must not become a desktop user ID.");
      } else {
        const before = read("SELECT stock FROM goods WHERE id = ?", [goods.id])[0].stock;
        const first = await createForActor(payload);
        assert.equal((await createForActor(payload)).order.orderNo, first.order.orderNo);
        await assert.rejects(() => createForActor({ ...payload, items: [{ goodsId: goods.id, quantity: 2 }] }), (error) => error.code === "SUBMISSION_CONTENT_CONFLICT");
        assert.equal(read("SELECT stock FROM goods WHERE id = ?", [goods.id])[0].stock, before - 1);
        await store.mutateMobileOrderDeleteInDatabase(actor, first.order.orderNo, identity);
        const retry = await createForActor(payload);
        assert.equal(retry.order.orderNo, first.order.orderNo);
        assert.equal(retry.duplicate, true);
        assert.equal(read("SELECT stock FROM goods WHERE id = ?", [goods.id])[0].stock, before);
        assert.equal(read("SELECT COUNT(*) AS n FROM sales_order WHERE client_order_id = ?", [payload.clientOrderId])[0].n, 1);
        const result = await store.queryDatabaseDetail({ module: "mobileOrderSubmission", identity, submissionProtocol: 4, actor, submissionId: payload.clientOrderId });
        assert.equal(result.order.orderNo, first.order.orderNo);
        const hidden = await store.queryDatabaseDetail({ module: "mobileOrderSubmission", identity, submissionProtocol: 4, actor: { ...actor, id: customer.id + 1 }, submissionId: payload.clientOrderId });
        assert.equal(hidden.status, "not_found");
      }
    } else if (selected === "R09") {
      const payload = { name: "无流水月结账户", accountType: "cash", currency: "NGN", openingDate: "2024-01-01", openingBalance: 1000, actorUsername: "audit_test" };
      const account = (await store.mutateFinanceInDatabase("desktop-finance-account-save", payload)).account;
      await store.mutateFinanceInDatabase("desktop-finance-period-close-month", { periodKey: "2024-01", financePeriodCloseAuthorized: true,
        accounts: [{ accountId: account.id, actualBalance: 1000 }], actorUsername: "audit_test" });
      await assert.rejects(() => store.mutateFinanceInDatabase("desktop-finance-account-save", { ...payload, id: account.id, openingBalance: 2000 }), /期初|结账|月结|关闭/);
      assert.equal(read("SELECT opening_balance FROM finance_account WHERE id = ?", [account.id])[0].opening_balance, 1000);
    } else if (selected === "R11") {
      const created = await order();
      await store.mutateOrderPaymentInDatabase({ orderNo: created.orderNo, parts: { cashAmount: created.payableAmount }, collection: true, method: "现金", actor: "audit_test" });
      const before = read("SELECT id,stock FROM goods ORDER BY id");
      await assert.rejects(() => store.mutateActionInDatabase("desktop-return-save", { customer: customer.name, salesRep: customer.salesRep, sourceOrderNo: created.orderNo,
        items: [{ goodsId: otherGoods.id, sourceOrderLineId: created.items[0].lineId, quantity: 1, size: otherGoods.size, color: otherGoods.color, unitPrice: 1000, manualUnitPrice: 1000 }], actor: "audit_test" }), /商品|订单行|不匹配/);
      assert.deepEqual(read("SELECT id,stock FROM goods ORDER BY id"), before);
      assert.equal(read("SELECT COUNT(*) AS n FROM return_order WHERE customer = ?", [customer.name])[0].n, 0);
    } else if (selected === "R14") {
      await store.mutateActionInDatabase("desktop-sales-rep-save",{name:"范围外代表",phone:"",commissionRate:0,actor:"audit_test"});
      await store.mutateActionInDatabase("desktop-customer-save",{name:"范围外客户",salesRep:"范围外代表",actor:"audit_test"});
      const inside=await order(),outside=(await store.mutateDesktopOrderCreateInDatabase({customer:"范围外客户",salesRep:"范围外代表",date:localDateStamp(),
        items:[{goodsId:goods.id,quantity:2}],actor:"audit_test"})).order;
      for(const record of [inside,outside])await store.mutateOrderPaymentInDatabase({orderNo:record.orderNo,parts:{cashAmount:0},collection:true,method:"现金",actor:"audit_test"});
      const actor={type:"user",id:1,salesRepScope:null,capabilities:{canViewCustomers:true}};
      const full=await store.queryDatabaseList({module:"mobileCustomers",actor,pageSize:200});
      const expected=full.rows.filter(row=>row.salesRep===customer.salesRep).reduce((sum,row)=>sum+row.arrearsAmount,0);
      assert(full.summary.arrearsAmount>expected);
      for(const scoped of [{...actor,salesRepScope:[customer.salesRep]},{type:"salesRep",name:customer.salesRep}]) {
        const result=await store.queryDatabaseList({module:"mobileCustomers",actor:scoped,pageSize:1});
        assert.equal(result.summary.arrearsAmount,expected,"The summary must use the full authorized scope, independent of the page size.");
        assert(result.rows.every(row=>row.salesRep===customer.salesRep));
      }
      const empty=await store.queryDatabaseList({module:"mobileCustomers",actor:{...actor,salesRepScope:[]}});
      assert.equal(empty.rows.length,0);assert.equal(empty.summary.arrearsAmount,0);
    } else if (selected === "R12") {
      const result = await store.queryDatabaseList({ module: "customerManage", page: 1, pageSize: 50, filters: { __scopeSalesReps: [customer.salesRep] } });
      assert(result.rows.some((row) => row.name === customer.name));
      assert(result.rows.every((row) => row.salesRep === customer.salesRep));
    } else throw new Error("Unknown audit case " + selected);
    console.log("AUDIT_REGRESSION_PASS " + selected);
  })().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    const resolved = path.resolve(dataRoot);
    assert(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith("business-manager-audit-regression-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
}
