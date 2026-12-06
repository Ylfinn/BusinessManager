(function initializeRendererDatabaseTasks(global) {
  "use strict";
  const tasks = new Map();
  const taskLimit = 256;
  const completedLimit = 4;
  let epoch = 0, automaticVersion = 0, automaticStatus = null, automaticError = "", statusPromise = null, retrying = false;
  let notify = () => {};
  const text = value => String(value ?? "");
  const amount = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
  const terminal = task => Boolean(task.completed || task.failed || task.phase === "cancelled");
  const bytes = value => global.RendererCloudPages.bytes(value);
  const labels = {
    createAutomaticDatabaseBackup: "自动备份", createUpdateDatabaseBackup: "升级前备份",
    createVerifiedOnlineDatabaseBackup: "创建本机备份", queryBusinessBackupFile: "准备备份文件",
    prepareBusinessBackupFile: "读取备份文件", queryBusinessBackupSnapshot: "准备业务备份",
    queryBusinessBackupInfo: "检查备份内容", importBusinessBackupFile: "恢复本地账本",
    restoreDatabaseFileFromBackup: "恢复本地账本", createReportReadSnapshot: "准备报表数据",
    createDashboardSalesProjection: "准备销售数据", queryFinanceReportData: "导出资金报表",
    rebuildDatabaseSummaries: "重建统计汇总", checkDatabaseSummaries: "检查统计汇总"
  };
  const phases = {
    queued: "等待执行", read: "读取数据", "copying-database": "正在生成备份",
    "hashing-database": "校验备份完整性", fingerprinting: "校验业务数据",
    "writing-snapshot": "写入备份文件", "encrypting-backup": "加密备份文件",
    "decrypting-backup": "解密备份文件", "publishing-backup": "保存备份文件",
    "validating-preview": "校验备份内容", "validating-backup": "校验备份内容",
    "indexing-backup": "读取备份内容", "preparing-import": "准备恢复数据",
    "before-replace": "准备写入账本", committing: "正在写入账本", replacing: "正在替换账本"
  };
  const tableLabels = { sales_order: "订单", orders: "订单", sales_order_item: "订单商品",
    order_payment: "付款记录", return_order: "退货记录", customer: "客户", customers: "客户",
    goods: "商品", inventory_move: "库存单据", stock_history: "库存历史", audit_log: "操作日志" };

  function taskPresentation(task) {
    const done = terminal(task);
    const phase = task.completed ? "已完成" : task.phase === "cancelled" ? "已取消"
      : task.failed ? (task.cancelRequested ? "任务已结束" : "处理失败")
        : task.cancelRequested ? "已请求取消，正在结束任务" : phases[task.phase] || "正在处理";
    const metrics = [];
    if (amount(task.bytes) !== null) metrics.push(amount(task.totalBytes) > 0 ? `${bytes(task.bytes)} / ${bytes(task.totalBytes)}` : `已处理 ${bytes(task.bytes)}`);
    if (amount(task.rows) !== null) {
      const label = tableLabels[task.table] || tableLabels[text(task.section).split(".").at(-1)] || "记录";
      metrics.push(`${label} ${Math.trunc(task.rows).toLocaleString("zh-CN")} 行`);
    }
    return { title: labels[task.method] || "数据处理", phase, detail: [task.message, ...metrics].filter(Boolean).join(" · "), done,
      measured: !done && amount(task.bytes) !== null && amount(task.totalBytes) > 0,
      canCancel: !done && task.cancellable === true && !task.cancelRequested };
  }

  function visibleTasks() {
    const all = [...tasks.values()].reverse();
    return [...all.filter(task => !terminal(task)), ...all.filter(terminal).sort((left, right) => right.updatedAt - left.updatedAt).slice(0, completedLimit)];
  }

  function renderTaskPanel(root) {
    const values = visibleTasks();
    root.hidden = !values.length;
    const list = root.querySelector(".database-task-list"), retained = new Set();
    const existing = new Map([...list.children].map(node => [node.dataset.taskId, node]));
    for (const [index, task] of values.entries()) {
      const view = taskPresentation(task);
      let row = existing.get(task.taskId);
      if (!row) {
        row = document.createElement("div"); row.className = "database-task-row"; row.dataset.taskId = task.taskId;
        row.innerHTML = '<div class="database-task-heading"><strong></strong><span></span></div><p class="database-task-detail"></p><progress></progress><button type="button" class="ghost" data-database-task-cancel>取消</button>';
        row.querySelector("button").onclick = () => cancelTask(task.taskId);
      }
      retained.add(task.taskId);
      row.classList.toggle("failed", Boolean(task.failed && !task.cancelRequested));
      row.querySelector("strong").textContent = view.title;
      row.querySelector(".database-task-heading span").textContent = view.phase;
      row.querySelector("p").textContent = view.detail;
      row.querySelector("p").hidden = !view.detail;
      const progress = row.querySelector("progress"); progress.hidden = view.done;
      progress.setAttribute("aria-label", `${view.title}进度`);
      if (view.measured) { progress.max = task.totalBytes; progress.value = task.bytes; }
      else { progress.removeAttribute("value"); progress.removeAttribute("max"); }
      const cancel = row.querySelector("button");
      cancel.hidden = view.done; cancel.disabled = !view.canCancel || !global.desktopAPI?.cancelDatabaseTask;
      cancel.textContent = task.cancelRequested ? "取消中…" : task.cancellable ? "取消" : "当前阶段不可取消";
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
    }
    for (const row of [...list.children]) if (!retained.has(row.dataset.taskId)) row.remove();
  }

  function renderTasks() {
    document.querySelectorAll("[data-database-task-panel]").forEach(renderTaskPanel);
  }

  async function cancelTask(taskId) {
    const task = tasks.get(taskId), started = epoch;
    if (!task || !taskPresentation(task).canCancel || !global.desktopAPI?.cancelDatabaseTask) return;
    task.cancelRequested = true; renderTasks();
    try {
      const result = await global.desktopAPI.cancelDatabaseTask({ taskId });
      if (started !== epoch || tasks.get(taskId) !== task || terminal(task)) return;
      if (!result?.cancelled) {
        task.cancelRequested = false; task.cancellable = false;
        task.message = "任务已结束或当前阶段无法取消。";
      }
    } catch (error) {
      if (started !== epoch || tasks.get(taskId) !== task) return;
      task.cancelRequested = false; notify(error?.message || "取消请求未成功，请重试。");
    } finally { if (started === epoch) renderTasks(); }
  }

  function update(value) {
    if (!value || typeof value !== "object") return;
    const taskId = text(value.taskId).slice(0, 160);
    if (!taskId) return;
    const previous = tasks.get(taskId);
    if (previous && terminal(previous) && !value.completed && !value.failed && value.phase !== "cancelled") return;
    const phase = text(value.phase || previous?.phase).slice(0, 80);
    const task = previous || { taskId };
    if (phase !== task.phase || (value.table && value.table !== task.table)) {
      for (const key of ["bytes", "totalBytes", "rows", "table", "section", "message"]) delete task[key];
    }
    Object.assign(task, { method: text(value.method || task.method).slice(0, 128), phase,
      cancellable: value.cancellable === true, completed: value.completed === true, failed: value.failed === true, updatedAt: Date.now() });
    for (const key of ["bytes", "totalBytes", "rows"]) if (amount(value[key]) !== null) task[key] = value[key];
    for (const key of ["table", "section", "message"]) if (typeof value[key] === "string") task[key] = value[key].slice(0, key === "message" ? 1200 : 160);
    tasks.set(taskId, task);
    const finished = [...tasks.values()].filter(terminal).sort((left, right) => left.updatedAt - right.updatedAt);
    for (const row of finished.slice(0, Math.max(0, finished.length - completedLimit))) tasks.delete(row.taskId);
    while (tasks.size > taskLimit) tasks.delete(tasks.keys().next().value);
    renderTasks();
    if (task.method === "createAutomaticDatabaseBackup") {
      automaticVersion += 1;
      automaticStatus = { ...(automaticStatus || {}), status: task.failed ? "failed" : task.completed ? "completed" : phase === "queued" ? "queued" : "running", phase,
        message: task.message || "" };
      renderAutomaticStatus();
      if (terminal(task)) void refreshAutomaticStatus({ afterPending: true });
    }
  }

  function createTaskPanel() {
    const root = document.createElement("section"); root.className = "database-task-panel";
    root.dataset.databaseTaskPanel = ""; root.setAttribute("aria-label", "数据处理任务");
    root.innerHTML = '<h3>数据处理任务</h3><div class="database-task-list" role="status" aria-live="polite"></div>';
    renderTaskPanel(root); return root;
  }

  function renderAutomaticCard(root) {
    const value = automaticStatus || {}, state = value.status;
    const active = value.active === true || [...tasks.values()].some(task => task.method === "createAutomaticDatabaseBackup" && !terminal(task));
    const label = automaticError ? "状态读取失败" : state === "failed" ? "备份失败"
      : state === "running" || state === "queued" ? (active || retrying ? (state === "queued" ? "等待开始" : "正在备份") : "上次备份未记录完成") : state === "completed" ? "备份正常"
        : statusPromise ? "正在读取状态" : "尚无成功记录";
    root.dataset.tone = automaticError || state === "failed" ? "danger" : state === "completed" ? "success" : "neutral";
    root.querySelector("[data-automatic-status]").textContent = label;
    const successful = value.lastSuccessful;
    root.querySelector("[data-automatic-last-success]").textContent = successful
      ? [successful.date || (successful.mtimeMs ? new Date(successful.mtimeMs).toLocaleString("zh-CN", { hour12: false }) : "已完成"), amount(successful.bytes) !== null ? bytes(successful.bytes) : ""].filter(Boolean).join(" · ")
      : "暂无成功备份";
    root.querySelector("[data-automatic-disk]").textContent = amount(value.availableBytes) !== null ? bytes(value.availableBytes) : "暂未读取";
    const message = automaticError || value.message || (state === "running" && (active || retrying) ? phases[value.phase] || "正在生成备份" : "");
    root.querySelector("[data-automatic-message]").textContent = message;
    root.querySelector("[data-automatic-message]").hidden = !message;
    const warnings = root.querySelector("[data-automatic-warnings]");
    const warningValues = Array.isArray(value.warnings) ? value.warnings.filter(item => typeof item === "string").slice(0, 8) : [];
    if (warnings.dataset.values !== JSON.stringify(warningValues)) {
      warnings.replaceChildren(...warningValues.map(value => { const item = document.createElement("li"); item.textContent = value.slice(0, 1200); return item; }));
      warnings.dataset.values = JSON.stringify(warningValues);
    }
    warnings.hidden = !warningValues.length;
    root.querySelector("[data-automatic-refresh]").disabled = Boolean(statusPromise);
    const retry = root.querySelector("[data-automatic-retry]");
    retry.hidden = !root.__automaticBackupAdmin || !global.desktopAPI?.retryAutomaticBackup;
    retry.disabled = retrying || Boolean(statusPromise) || active;
    retry.textContent = retrying ? "正在备份…" : state === "failed" ? "重试自动备份" : "重新备份";
  }

  function renderAutomaticStatus() {
    document.querySelectorAll("[data-automatic-backup-panel]").forEach(renderAutomaticCard);
  }

  function refreshAutomaticStatus({ afterPending = false } = {}) {
    const started = epoch, version = automaticVersion;
    if (statusPromise) return afterPending ? statusPromise.then(() => started === epoch ? refreshAutomaticStatus() : undefined) : statusPromise;
    if (!global.desktopAPI?.getAutomaticBackupStatus) return Promise.resolve();
    const pending = Promise.resolve().then(() => global.desktopAPI.getAutomaticBackupStatus()).then(value => {
      if (started === epoch) {
        const received = value && typeof value === "object" ? value : {};
        automaticStatus = version === automaticVersion ? received : { ...received, status: automaticStatus?.status, phase: automaticStatus?.phase, message: automaticStatus?.message };
        automaticError = "";
      }
    }, error => { if (started === epoch) automaticError = error?.message || "暂时无法读取自动备份状态。"; }).finally(() => {
      if (statusPromise === pending) statusPromise = null;
      if (started === epoch) renderAutomaticStatus();
    });
    statusPromise = pending; renderAutomaticStatus(); return pending;
  }

  async function retryAutomaticBackup() {
    if (retrying || !global.desktopAPI?.retryAutomaticBackup) return;
    const started = epoch; retrying = true; automaticError = ""; renderAutomaticStatus();
    try { await global.desktopAPI.retryAutomaticBackup(); }
    catch (error) { if (started === epoch) notify(error?.message || "自动备份未完成，请检查状态后重试。"); }
    finally {
      if (started === epoch) { retrying = false; await refreshAutomaticStatus({ afterPending: true }); renderAutomaticStatus(); }
    }
  }

  function createAutomaticBackupPanel({ admin = false } = {}) {
    const root = document.createElement("section"); root.className = "automatic-backup-panel";
    root.dataset.automaticBackupPanel = ""; root.__automaticBackupAdmin = Boolean(admin);
    root.innerHTML = '<div class="automatic-backup-heading"><h3>本机自动备份</h3><span data-automatic-status role="status"></span></div><dl><div><dt>最近成功</dt><dd data-automatic-last-success></dd></div><div><dt>磁盘可用空间</dt><dd data-automatic-disk></dd></div></dl><p data-automatic-message></p><ul data-automatic-warnings></ul><div class="automatic-backup-actions"><button type="button" class="ghost" data-automatic-refresh>刷新状态</button><button type="button" class="primary" data-automatic-retry>重试自动备份</button></div>';
    root.querySelector("[data-automatic-refresh]").onclick = () => refreshAutomaticStatus();
    root.querySelector("[data-automatic-retry]").onclick = () => { if (root.__automaticBackupAdmin) void retryAutomaticBackup(); };
    void refreshAutomaticStatus(); renderAutomaticCard(root); return root;
  }

  function reset() {
    epoch += 1; automaticVersion += 1; tasks.clear(); automaticStatus = null; automaticError = ""; statusPromise = null; retrying = false;
    renderTasks(); renderAutomaticStatus();
  }

  global.RendererDatabaseTasks = Object.freeze({ update, createTaskPanel, createAutomaticBackupPanel, refreshAutomaticStatus, reset,
    taskPresentation, configure: options => { notify = typeof options?.onError === "function" ? options.onError : () => {}; } });
})(window);
