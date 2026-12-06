const api = window.maintenanceAPI;
const byId = (id) => document.getElementById(id);
let current = null;
let activeRepair = null;
let maintenanceEpoch = 0, statusRequest = 0, repairRequest = 0, displayedRepairRequest = 0;
const confirmRepair = (value, owner) => api.confirm({ ...value, confirmationProof: owner?.confirmationProof, confirmed: true });
function retireRepair() {
  repairRequest += 1;
  activeRepair = null;
  const dialog = byId('repair-dialog');
  if (dialog.open) dialog.close();
}
function repairOwner() {
  retireRepair();
  const owner = current, epoch = maintenanceEpoch, request = repairRequest;
  return { owner, isCurrent: () => owner?.authentication?.authenticated === true && current === owner
    && maintenanceEpoch === epoch && repairRequest === request };
}

function text(value) { return String(value ?? "").trim(); }
function setText(id, value) { byId(id).textContent = text(value) || "-"; }
function message(value, error = false) {
  const node = byId("notice");
  node.textContent = text(value);
  node.className = text(value) ? `notice visible${error ? " error" : ""}` : "notice";
}
function pendingItemLabel(row) {
  if (row.commissionMigrationCustomerPending) return `客户身份：${row.customer || "未知客户"}`;
  return `历史退货：${row.returnNo || row.id || "未编号"}`;
}
function pendingItemDetail(row) {
  if (row.commissionMigrationCustomerPending) return [row.returnNo, row.sourceOrderNo, row.salesRep].filter(Boolean).join(" / ");
  const count = (row.items || []).filter((item) => item.associationStatus === "pending-confirmation").length;
  return [row.sourceOrderNo && `原订单 ${row.sourceOrderNo}`, count && `${count} 个商品行待关联`].filter(Boolean).join(" / ");
}

async function openCustomerRepair(row) {
  const { owner, isCurrent } = repairOwner();
  if (!isCurrent()) return;
  const result = await api.customers({ name: row.customer });
  if (!isCurrent()) return;
  const customerName = text(row.customer).toLowerCase();
  const salesRep = text(row.salesRep).toLowerCase();
  const candidates = (result.rows || []).filter((item) => text(item.name).toLowerCase() === customerName)
    .filter((item) => !salesRep || text(item.salesRep).toLowerCase() === salesRep);
  if (!candidates.length) throw new Error("没有找到名称和销售代表一致的客户，请先导出恢复包并联系技术支持。");
  byId("dialog-title").textContent = "确认历史客户身份" + (row.returnNo ? ` - ${row.returnNo}` : "");
  byId("dialog-body").innerHTML = "";
  const label = document.createElement("label");
  label.textContent = "选择真实客户";
  const select = document.createElement("select");
  select.innerHTML = '<option value="">请选择客户</option>';
  for (const customer of candidates) {
    const option = document.createElement("option");
    option.value = String(customer.id);
    option.textContent = `${customer.name} / ${customer.phone || "无手机号"} / #${customer.id}`;
    select.appendChild(option);
  }
  label.appendChild(select);
  byId("dialog-body").appendChild(label);
  activeRepair = () => {
    if (!isCurrent()) throw new Error("核对信息已经变化，请重新选择维护项目。");
    if (!Number(select.value)) throw new Error("请选择真实客户。");
    const issueType = text(row.commissionMigrationIssueType || "return");
    return issueType === "return"
      ? confirmRepair({ kind: "return-customer", returnId: row.id, returnNo: row.returnNo, customerId: Number(select.value) }, owner)
      : confirmRepair({ kind: "commission-customer", issueType, issueId: row.commissionMigrationIssueId, customerId: Number(select.value) }, owner);
  };
  byId('dialog-confirm').disabled = false;
  displayedRepairRequest = repairRequest;
  byId("repair-dialog").showModal();
}

async function openLineRepair(row) {
  const { owner, isCurrent } = repairOwner();
  if (!isCurrent()) return;
  const detail = await api.order({ orderNo: row.sourceOrderNo });
  if (!isCurrent()) return;
  if (!detail?.row) throw new Error("找不到原订单，不能自动建立历史退货关联。");
  const sourceItems = detail.row.items || [];
  const pending = (row.items || []).map((item, itemIndex) => ({ item, itemIndex }))
    .filter(({ item }) => item.associationStatus === "pending-confirmation");
  byId("dialog-title").textContent = `确认历史退货商品行 - ${row.returnNo || row.id}`;
  byId("dialog-body").innerHTML = "";
  const selections = [];
  for (const entry of pending) {
    const label = document.createElement("label");
    label.textContent = `${entry.item.itemName || entry.item.goodsName || "商品"} / ${entry.item.size || "-"} / ${entry.item.color || "-"}`;
    const select = document.createElement("select");
    select.innerHTML = '<option value="">请选择原订单行</option>';
    for (const line of sourceItems.filter((item) => !entry.item.goodsId || Number(item.goodsId) === Number(entry.item.goodsId))) {
      const option = document.createElement("option");
      option.value = text(line.lineId);
      option.textContent = `${line.itemName || line.goodsName || "商品"} / ${line.size || "-"} / ${line.color || "-"} / 数量 ${line.quantity || 0}`;
      select.appendChild(option);
    }
    label.appendChild(select);
    byId("dialog-body").appendChild(label);
    selections.push({ itemIndex: entry.itemIndex, select });
  }
  activeRepair = () => {
    if (!isCurrent()) throw new Error("核对信息已经变化，请重新选择维护项目。");
    if (selections.some((entry) => !entry.select.value)) throw new Error("请为每个待处理商品选择原订单行。");
    return confirmRepair({
      kind: "return-lines",
      returnId: row.id,
      returnNo: row.returnNo,
      items: selections.map((entry) => ({ itemIndex: entry.itemIndex, sourceOrderLineId: entry.select.value }))
    }, owner);
  };
  byId('dialog-confirm').disabled = false;
  displayedRepairRequest = repairRequest;
  byId("repair-dialog").showModal();
}

function render(status) {
  retireRepair();
  current = status;
  document.title = status.companyName ? `${status.companyName} 数据维护` : '数据维护';
  byId('maintenance-login').hidden = status.authentication?.authenticated === true;
  byId('maintenance-authenticated').hidden = status.authentication?.authenticated !== true;
  byId('maintenance-username').textContent = status.authentication?.username || '';
  setText("version", `v${status.appVersion || ""}`);
  setText("source-version", status.sourceBefore?.sourceAppVersion || status.source?.sourceAppVersion || "历史版本");
  setText("schema-version", status.source?.schemaVersion ?? status.sourceBefore?.schemaVersion ?? 0);
  setText("data-format", status.source?.sourceDataFormat || status.sourceBefore?.sourceDataFormat);
  setText("integrity", status.source?.quickCheck || status.health?.quickCheck?.[0] || "unknown");
  const rows = status.pending?.rows || [];
  byId("pending-count").textContent = `${Number(status.pending?.total || rows.length)} 项`;
  byId("pending").innerHTML = "";
  for (const row of rows) {
    const article = document.createElement("article");
    const detail = document.createElement("div");
    const title = document.createElement("strong");
    const meta = document.createElement("span");
    title.textContent = pendingItemLabel(row);
    meta.textContent = pendingItemDetail(row);
    detail.append(title, meta);
    const button = document.createElement("button");
    button.type = "button";
    button.disabled = status.authentication?.authenticated !== true;
    button.textContent = row.commissionMigrationCustomerPending ? "确认客户" : "关联订单行";
    button.onclick = () => (row.commissionMigrationCustomerPending ? openCustomerRepair(row) : openLineRepair(row)).catch((error) => message(error.message, true));
    article.append(detail, button);
    byId("pending").appendChild(article);
  }
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = status.nextAction === "ready" ? "迁移检查已完成，可以继续启动新版本。" : "无法读取迁移项目，请导出诊断报告和恢复包。";
    byId("pending").appendChild(empty);
  }
  const labels = { ready: "检查通过", "manual-repair-required": "需要人工确认", "recovery-required": "需要恢复处理" };
  byId("classification").textContent = labels[status.nextAction] || "检查未通过";
  byId("continue").disabled = status.nextAction !== "ready";
  if (status.startupError) message(status.startupError, true);
  else if (status.nextAction === "manual-repair-required") message("系统不会猜测历史客户或订单行。请逐项核对，所有确认均在事务中完成。", false);
  else if (status.nextAction === "recovery-required") message("数据库无法安全迁移。请先导出恢复包和诊断报告，不要删除现有数据文件。", true);
  else message("");
}

async function refresh() {
  const epoch = maintenanceEpoch, request = ++statusRequest;
  retireRepair();
  const status = await api.refresh();
  if (epoch === maintenanceEpoch && request === statusRequest) render(status);
}
byId('maintenance-login').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget, fields = new FormData(form);
  const credentials = { username: fields.get('username'), password: fields.get('password') };
  form.elements.password.value = '';
  const epoch = ++maintenanceEpoch, request = ++statusRequest;
  retireRepair(); current = null;
  try { const status = await api.login(credentials); if (epoch === maintenanceEpoch && request === statusRequest) render(status); }
  catch (error) { if (epoch === maintenanceEpoch && request === statusRequest) message(error.message, true); }
};
byId('maintenance-logout').onclick = async () => {
  const epoch = ++maintenanceEpoch; statusRequest += 1; retireRepair();
  if (current) render({ ...current, authentication: { authenticated: false }, confirmationProof: null });
  try { await api.logout(); if (epoch === maintenanceEpoch) await refresh(); }
  catch (error) { if (epoch === maintenanceEpoch) message(error.message, true); }
};
byId("refresh").onclick = () => refresh().catch((error) => message(error.message, true));
byId("show-data").onclick = () => api.showData();
byId("export-report").onclick = () => api.exportReport().then((result) => { if (!result.canceled) message(`诊断报告已导出：${result.path}`); }).catch((error) => message(error.message, true));
byId("export-recovery").onclick = () => api.exportRecovery().then((result) => { if (!result.canceled) message(`恢复包已导出：${result.path}`); }).catch((error) => message(error.message, true));
byId("continue").onclick = () => api.continueUpdate().catch((error) => message(error.message, true));
byId("repair-dialog").addEventListener("close", () => {
  if (!byId('repair-dialog').open && displayedRepairRequest === repairRequest) { activeRepair = null; repairRequest += 1; }
});
byId("dialog-confirm").onclick = async (event) => {
  event.preventDefault();
  const repair = activeRepair, epoch = maintenanceEpoch, request = repairRequest;
  if (!repair) return;
  activeRepair = null; byId('dialog-confirm').disabled = true;
  try {
    await repair();
    if (epoch !== maintenanceEpoch || request !== repairRequest) return;
    byId("repair-dialog").close();
    await refresh();
  } catch (error) { if (epoch === maintenanceEpoch && request === repairRequest) message(error.message, true); }
  finally { if (epoch === maintenanceEpoch && request === repairRequest && byId('repair-dialog').open) { activeRepair = repair; byId('dialog-confirm').disabled = false; } }
};

const bootstrapEpoch = maintenanceEpoch, bootstrapRequest = ++statusRequest;
api.bootstrap().then(status => { if (bootstrapEpoch === maintenanceEpoch && bootstrapRequest === statusRequest) render(status); })
  .catch(error => { if (bootstrapEpoch === maintenanceEpoch && bootstrapRequest === statusRequest) message(error.message, true); });
