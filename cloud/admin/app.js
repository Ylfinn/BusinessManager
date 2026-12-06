(() => {
  "use strict";

  const apiBase = String(window.BUSINESS_MANAGER_CLOUD_API || "").replace(/\/$/, "");
  const content = document.getElementById("content");
  const layerRoot = document.getElementById("layerRoot");
  const toastRegion = document.getElementById("toastRegion");
  const sidebar = document.getElementById("sidebar");
  const sidebarScrim = document.getElementById("sidebarScrim");
  const pageTitle = document.getElementById("pageTitle");
  const pageSubtitle = document.getElementById("pageSubtitle");
  const serviceDot = document.getElementById("serviceDot");
  const serviceStatus = document.getElementById("serviceStatus");
  const sellerEmail = document.getElementById("sellerEmail");
  const environmentDot = document.getElementById("environmentDot");
  const environmentLabel = document.getElementById("environmentLabel");

  const viewMeta = {
    dashboard: ["运营概览", "授权、设备和云备份的实时运营状态"],
    licenses: ["卡密管理", "统一管理卡密、生成批次和授权方案"],
    accounts: ["客户账号", "查看账号授权、设备和备份使用情况"],
    devices: ["设备管理", "管理已激活设备和设备转移"],
    backups: ["云备份", "检查备份健康状态并执行受控恢复"],
    releases: ["版本与客户端", "查看已发布客户端和更新渠道"],
    audit: ["操作日志", "追踪所有卖方敏感操作和变更原因"],
    system: ["系统状态", "核对运行环境、密钥版本和服务配置"]
  };

  const state = {
    view: "dashboard",
    licenseTab: "keys",
    filters: Object.create(null),
    pages: Object.create(null),
    currentPayload: null,
    loadingToken: 0
  };
  let sellerReauthPromise = null;
  let backupGroupRequest = 0;

  class ConsoleApiError extends Error {
    constructor(message, code, status, detail, requestId) {
      super(message);
      this.name = "ConsoleApiError";
      this.code = code || "REQUEST_FAILED";
      this.status = status || 0;
      this.detail = detail ?? null;
      this.requestId = requestId || "";
    }
  }

  function sellerReauthNonce() {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  function openSellerReauthDialog() {
    return new Promise((resolve, reject) => {
      const nonce = sellerReauthNonce();
      const callbackUrl = new URL("/seller/reauth-complete.html", location.origin);
      callbackUrl.searchParams.set("nonce", nonce);
      const logoutUrl = new URL("/cdn-cgi/access/logout", location.origin);
      logoutUrl.searchParams.set("returnTo", callbackUrl.toString());
      let popup = null;
      let settled = false;
      let polling = false;
      let callbackObserved = false;
      let closedPolls = 0;

      const scrim = document.createElement("div");
      scrim.className = "seller-reauth-scrim";
      scrim.innerHTML = `<section class="seller-reauth-dialog" role="dialog" aria-modal="true" aria-labelledby="sellerReauthTitle">
        <span class="seller-reauth-mark">${icon("shield-check")}</span>
        <div><h2 id="sellerReauthTitle">重新验证卖方身份</h2><p>当前操作尚未执行。为保护卡密、客户授权和云备份，请通过 Cloudflare Access 快速验证身份。</p></div>
        <div class="seller-reauth-status" data-reauth-status aria-live="polite">验证成功后会自动继续刚才的操作，已填写内容不会丢失。</div>
        <div class="seller-reauth-actions">
          <button type="button" class="button secondary" data-reauth-cancel>取消</button>
          <button type="button" class="button" data-reauth-start>立即验证</button>
        </div>
      </section>`;
      document.body.append(scrim);
      hydrate(scrim);

      const status = scrim.querySelector("[data-reauth-status]");
      const startButton = scrim.querySelector("[data-reauth-start]");
      const cancelButton = scrim.querySelector("[data-reauth-cancel]");

      const cleanup = () => {
        window.removeEventListener("message", onMessage);
        scrim.remove();
      };
      const finish = (handler, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        handler(value);
      };
      const cancel = (message = "已取消重新验证，原操作未执行。") => {
        try { popup?.close(); } catch (_error) {}
        finish(reject, new ConsoleApiError(message, "SELLER_REAUTH_CANCELLED", 0));
      };
      const verifyFreshSession = async () => {
        if (polling || settled) return;
        polling = true;
        const deadline = Date.now() + 3 * 60 * 1000;
        status.textContent = "正在等待 Cloudflare Access 验证完成...";
        while (!settled && Date.now() < deadline) {
          try {
            await request("/v1/seller/reauth-status", { skipSellerReauth: true });
            try { popup?.close(); } catch (_error) {}
            finish(resolve, true);
            return;
          } catch (_error) {
            if (popup?.closed) closedPolls += 1;
            else closedPolls = 0;
            if (closedPolls >= 2 && !callbackObserved) {
              cancel("验证窗口已关闭，原操作未执行。");
              return;
            }
          }
          await delay(1000);
        }
        if (!settled) cancel("重新验证已超时，原操作未执行，请重试。");
      };
      const onMessage = (event) => {
        if (event.origin !== location.origin || event.data?.type !== "seller-reauth-complete" || event.data?.nonce !== nonce) return;
        callbackObserved = true;
        verifyFreshSession();
      };

      window.addEventListener("message", onMessage);
      cancelButton.addEventListener("click", () => cancel());
      startButton.addEventListener("click", () => {
        popup = window.open(logoutUrl.toString(), `seller-reauth-${nonce}`, "popup,width=520,height=680,resizable=yes,scrollbars=yes");
        if (!popup) {
          cancel("浏览器阻止了验证窗口，请允许本站弹窗后重试；原操作未执行。");
          return;
        }
        startButton.disabled = true;
        verifyFreshSession();
      });
      queueMicrotask(() => startButton.focus());
    });
  }

  function ensureSellerReauth() {
    if (!sellerReauthPromise) {
      const pending = openSellerReauthDialog();
      sellerReauthPromise = pending;
      pending.then(
        () => { if (sellerReauthPromise === pending) sellerReauthPromise = null; },
        () => { if (sellerReauthPromise === pending) sellerReauthPromise = null; }
      );
    }
    return sellerReauthPromise;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  }

  function icon(name) {
    return `<span data-icon="${escapeHtml(name)}"></span>`;
  }

  function hydrate(root = document) {
    window.SellerIcons?.hydrate(root);
  }

  function number(value) {
    return new Intl.NumberFormat("zh-CN").format(Number(value || 0));
  }

  function bytes(value) {
    const size = Number(value || 0);
    if (size < 1024) return `${number(size)} B`;
    if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KB`;
    if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MB`;
    return `${(size / 1024 ** 3).toFixed(2)} GB`;
  }

  function dateTime(value, dateOnly = false) {
    if (!value) return "-";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return escapeHtml(value);
    return new Intl.DateTimeFormat("zh-CN", dateOnly
      ? { year: "numeric", month: "2-digit", day: "2-digit" }
      : { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(parsed);
  }

  function duration(row) {
    const fixed = row.fixed_expires_at || row.fixedExpiresAt;
    if (fixed) return `固定至 ${dateTime(fixed)}`;
    if (row.duration_unit === "permanent") return "永久";
    const labels = { day: "天", month: "个月", year: "年" };
    return `${number(row.duration_value)} ${labels[row.duration_unit] || row.duration_unit}`;
  }

  function localDateTimeValue(value) {
    if (!value) return "";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return "";
    const pad = (part) => String(part).padStart(2, "0");
    return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`;
  }

  function syncCustomSelect(select) {
    const shell = select.closest(".select-control");
    if (!shell) return;
    const trigger = shell.querySelector(".select-trigger");
    const selected = [...select.options].find((item) => item.value === select.value) || select.options[0];
    if (trigger) {
      trigger.querySelector(".select-value").textContent = selected?.textContent || "请选择";
      trigger.disabled = Boolean(select.disabled);
      trigger.setAttribute("aria-expanded", shell.classList.contains("open") ? "true" : "false");
    }
    shell.querySelectorAll(".select-option").forEach((option) => {
      const active = option.dataset.value === select.value;
      option.classList.toggle("selected", active);
      option.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  function closeCustomSelects(except = null) {
    document.querySelectorAll(".select-control.open").forEach((shell) => {
      if (shell !== except) {
        shell.classList.remove("open");
        const select = shell.querySelector("select");
        if (select) syncCustomSelect(select);
      }
    });
  }

  function enhanceSelects(root = document) {
    root.querySelectorAll("select:not([data-enhanced])").forEach((select) => {
      select.dataset.enhanced = "true";
      const shell = document.createElement("div");
      shell.className = "select-control";
      select.parentNode.insertBefore(shell, select);
      shell.append(select);
      select.classList.add("native-select");
      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "select-trigger";
      trigger.setAttribute("aria-haspopup", "listbox");
      trigger.innerHTML = `<span class="select-value"></span>${icon("chevron-down")}`;
      const menu = document.createElement("div");
      menu.className = "select-menu";
      menu.setAttribute("role", "listbox");
      [...select.options].forEach((option) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "select-option";
        item.dataset.value = option.value;
        item.setAttribute("role", "option");
        item.textContent = option.textContent;
        item.addEventListener("click", () => {
          select.value = option.value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
          shell.classList.remove("open");
          syncCustomSelect(select);
          trigger.focus();
        });
        menu.append(item);
      });
      shell.append(trigger, menu);
      trigger.addEventListener("click", () => {
        if (select.disabled) return;
        const opening = !shell.classList.contains("open");
        closeCustomSelects(opening ? shell : null);
        shell.classList.toggle("open", opening);
        syncCustomSelect(select);
        if (opening) menu.querySelector(`.select-option[data-value="${CSS.escape(select.value)}"]`)?.scrollIntoView({ block: "nearest" });
      });
      trigger.addEventListener("keydown", (event) => {
        const options = [...menu.querySelectorAll(".select-option")];
        const current = Math.max(0, options.findIndex((item) => item.dataset.value === select.value));
        if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) event.preventDefault();
        if (event.key === "Escape") { shell.classList.remove("open"); syncCustomSelect(select); return; }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          const next = event.key === "ArrowDown" ? Math.min(options.length - 1, current + 1) : Math.max(0, current - 1);
          select.value = options[next]?.dataset.value || select.value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
          shell.classList.add("open");
          syncCustomSelect(select);
        } else if (event.key === "Enter" || event.key === " ") {
          shell.classList.toggle("open");
          syncCustomSelect(select);
        }
      });
      select.addEventListener("change", () => {
        syncCustomSelect(select);
        syncLicenseDurationFields(select.closest("[data-license-duration-scope]") || document);
      });
      new MutationObserver(() => syncCustomSelect(select)).observe(select, { attributes: true, attributeFilter: ["disabled"] });
      syncCustomSelect(select);
      hydrate(shell);
    });
  }

  function syncLicenseDurationFields(root = document) {
    const scopes = root.matches?.("[data-license-duration-scope]") ? [root] : [...root.querySelectorAll("[data-license-duration-scope]")];
    scopes.forEach((scope) => {
      const unit = scope.querySelector("[data-license-duration-unit]");
      const valueField = scope.querySelector("[data-duration-value-field]");
      const fixedField = scope.querySelector("[data-fixed-expiry-field]");
      if (!unit || !valueField || !fixedField) return;
      const fixed = unit.value === "fixed";
      const permanent = unit.value === "permanent";
      valueField.hidden = fixed || permanent;
      fixedField.hidden = !fixed;
      const valueInput = valueField.querySelector("input");
      const fixedInput = fixedField.querySelector("input");
      if (valueInput) valueInput.disabled = fixed || permanent;
      if (fixedInput) { fixedInput.disabled = !fixed; fixedInput.required = fixed; }
      syncCustomSelect(unit);
    });
  }

  function scaleClass(value, maximum, axis) {
    const level = Math.max(1, Math.min(10, Math.ceil(Number(value || 0) / Math.max(1, Number(maximum || 1)) * 10)));
    return `${axis}-${level}`;
  }

  function statusBadge(status) {
    const map = {
      active: ["正常", "success"], enabled: ["启用", "success"], redeemed: ["已兑换", "info"],
      pending: ["待授权", "warning"], suspended: ["已暂停", "warning"], disabled: ["已停用", "danger"],
      revoked: ["已撤销", "danger"], expired: ["已过期", "danger"], deactivated: ["已解绑", "warning"],
      valid: ["正常", "success"], invalid: ["异常", "danger"], unlicensed: ["未授权", "warning"],
      stable: ["稳定版", "info"], internal: ["内测版", "warning"]
    };
    const [label, tone] = map[String(status)] || [status || "未知", ""];
    return `<span class="badge ${tone}">${escapeHtml(label)}</span>`;
  }

  function featureLabels(features) {
    const labels = { desktop: "桌面端", mobile: "移动端", backup: "云备份", updates: "客户端更新", remoteDashboard: "云端只读后台" };
    const rows = Array.isArray(features) ? features : [];
    return rows.length ? rows.map((item) => labels[item] || item).join("、") : "无附加功能";
  }

  function query(params) {
    const search = new URLSearchParams();
    Object.entries(params || {}).forEach(([key, value]) => {
      if (value !== "" && value !== null && value !== undefined) search.set(key, String(value));
    });
    const text = search.toString();
    return text ? `?${text}` : "";
  }

  async function request(path, options = {}) {
    const { skipSellerReauth = false, sellerReauthAttempted = false, ...fetchOptions } = options;
    const headers = new Headers(fetchOptions.headers || {});
    headers.set("x-requested-with", "XMLHttpRequest");
    if (fetchOptions.body !== undefined && !(fetchOptions.body instanceof FormData) && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const response = await fetch(`${apiBase}${path}`, { credentials: "include", ...fetchOptions, headers });
    if (fetchOptions.raw && response.ok) return response;
    const type = response.headers.get("content-type") || "";
    const payload = type.includes("json") ? await response.json().catch(() => ({})) : await response.text().catch(() => "");
    if (!response.ok) {
      const error = payload?.error || {};
      const apiError = new ConsoleApiError(error.message || `请求失败（${response.status}）`, error.code, response.status, error.detail, payload?.requestId);
      if (apiError.code === "SELLER_REAUTH_REQUIRED" && !skipSellerReauth && !sellerReauthAttempted) {
        await ensureSellerReauth();
        return request(path, { ...options, sellerReauthAttempted: true });
      }
      throw apiError;
    }
    return payload;
  }

  function toast(message, tone = "") {
    const node = document.createElement("div");
    node.className = `toast ${tone}`;
    const iconName = tone === "error" ? "circle-x" : tone === "warning" ? "alert-triangle" : "circle-check";
    node.innerHTML = `${icon(iconName)}<div>${escapeHtml(message)}</div>`;
    toastRegion.append(node);
    hydrate(node);
    setTimeout(() => node.remove(), 4200);
  }

  function showError(error) {
    const detail = error?.detail && typeof error.detail === "object" ? ` ${JSON.stringify(error.detail)}` : "";
    toast(`${error?.message || String(error)}${detail}`, "error");
  }

  function button(label, action, options = {}) {
    const tone = options.tone || "";
    return `<button type="button" class="button ${tone} ${options.small ? "small" : ""}" data-action="${escapeHtml(action)}"${options.id ? ` data-id="${escapeHtml(options.id)}"` : ""}${options.disabled ? " disabled" : ""}>${options.icon ? icon(options.icon) : ""}<span>${escapeHtml(label)}</span></button>`;
  }

  function inlineAction(label, action, id) {
    return `<button type="button" class="inline-link" data-action="${escapeHtml(action)}" data-id="${escapeHtml(id)}">${escapeHtml(label)}</button>`;
  }

  function loadingState(label = "正在加载数据") {
    return `<div class="loading-state">${icon("loader")}<strong>${escapeHtml(label)}</strong><span>请稍候</span></div>`;
  }

  function emptyState(title, description) {
    return `<div class="empty-state">${icon("inbox")}<strong>${escapeHtml(title)}</strong><span>${escapeHtml(description)}</span></div>`;
  }

  function pageHead(title, description, actions = "") {
    return `<div class="page-head"><div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(description)}</p></div>${actions ? `<div class="page-actions">${actions}</div>` : ""}</div>`;
  }

  function pagination(payload, key) {
    const page = Number(payload.page || 1);
    const pageSize = Number(payload.pageSize || 20);
    const total = Number(payload.total || 0);
    const pages = Math.max(1, Math.ceil(total / pageSize));
    return `<div class="pagination"><span>共 ${number(total)} 条，第 ${page} / ${pages} 页</span>
      <button type="button" data-page-key="${escapeHtml(key)}" data-page="${page - 1}" aria-label="上一页" title="上一页"${page <= 1 ? " disabled" : ""}>${icon("chevron-left")}</button>
      <button type="button" data-page-key="${escapeHtml(key)}" data-page="${page + 1}" aria-label="下一页" title="下一页"${page >= pages ? " disabled" : ""}>${icon("chevron-right")}</button></div>`;
  }

  function setContent(html) {
    content.innerHTML = `<div class="page-enter">${html}</div>`;
    hydrate(content);
    enhanceSelects(content);
    syncLicenseDurationFields(content);
  }

  function setLoading() {
    setContent(loadingState());
  }

  function setPageMeta(view) {
    const meta = viewMeta[view];
    pageTitle.textContent = meta[0];
    pageSubtitle.textContent = meta[1];
    content.classList.toggle("wide-data-view", !new Set(["dashboard", "system"]).has(view));
    document.querySelectorAll(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.view === view));
  }

  function closeSidebar() {
    sidebar.classList.remove("open");
    sidebarScrim.hidden = true;
  }

  function closeLayer() {
    backupGroupRequest += 1;
    layerRoot.replaceChildren();
  }

  function openLayer({ title, subtitle = "", body, wide = false, drawer = false, actions = "", onSubmit, onClose }) {
    closeLayer();
    const scrim = document.createElement("div");
    scrim.className = drawer ? "drawer-scrim" : "dialog-scrim";
    scrim.innerHTML = `<section class="${drawer ? "drawer" : `dialog ${wide ? "wide" : ""}`}" role="dialog" aria-modal="true" aria-labelledby="layerTitle">
      <header class="${drawer ? "drawer-head" : "dialog-head"}"><div><h2 id="layerTitle">${escapeHtml(title)}</h2>${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ""}</div><button type="button" class="icon-button" data-layer-close aria-label="关闭" title="关闭">${icon("x")}</button></header>
      <form id="layerForm" class="layer-form"><div class="${drawer ? "drawer-body" : "dialog-body"}">${body}</div>${actions ? `<footer class="dialog-actions">${actions}</footer>` : ""}</form>
    </section>`;
    layerRoot.append(scrim);
    hydrate(scrim);
    enhanceSelects(scrim);
    syncLicenseDurationFields(scrim);
    const close = () => { if (scrim.parentNode !== layerRoot) return; closeLayer(); onClose?.(); };
    scrim.querySelectorAll("[data-layer-close]").forEach((node) => node.addEventListener("click", close));
    scrim.addEventListener("mousedown", (event) => { if (event.target === scrim) close(); });
    const form = scrim.querySelector("#layerForm");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!onSubmit) return;
      const submit = form.querySelector('[type="submit"]');
      if (submit) submit.disabled = true;
      try {
        await onSubmit(new FormData(form), form);
      } catch (error) {
        showError(error);
        if (submit) submit.disabled = false;
      }
    });
    queueMicrotask(() => scrim.querySelector("input:not([type=hidden]):not([disabled]), .select-trigger:not([disabled]), textarea, button")?.focus());
    return { scrim, form, close };
  }

  function promptReason({ title, description, confirmLabel = "确认", danger = false, onConfirm }) {
    const layer = openLayer({
      title,
      subtitle: description,
      body: `<div class="notice ${danger ? "danger" : "warning"}">操作原因会写入审计日志，至少输入 3 个字符。</div><label class="field"><span>操作原因</span><textarea name="reason" maxlength="500" required placeholder="请说明本次操作的业务原因"></textarea></label>`,
      actions: `<button type="button" class="button secondary" data-layer-close>取消</button><button type="submit" class="button ${danger ? "danger" : ""}">${escapeHtml(confirmLabel)}</button>`,
      onSubmit: async (data) => {
        const reason = String(data.get("reason") || "").trim();
        if (reason.length < 3) throw new Error("操作原因至少需要 3 个字符。");
        await onConfirm(reason);
        layer.close();
      }
    });
  }

  function featureChecks(selected = []) {
    const set = new Set(selected);
    return `<div class="check-grid">
      ${[["desktop", "桌面端"], ["mobile", "移动端"], ["backup", "云备份"], ["updates", "客户端更新"], ["remoteDashboard", "云端只读后台"]].map(([value, label]) => `<label class="check-option"><input type="checkbox" name="features" value="${value}"${set.has(value) ? " checked" : ""}><span>${label}</span></label>`).join("")}
    </div>`;
  }

  function licenseFields(values = {}) {
    const unit = values.duration_mode || values.durationMode || (values.fixed_expires_at ? "fixed" : values.duration_unit || values.durationUnit || "month");
    const quotaMb = Math.round(Number(values.cloud_quota_bytes || values.cloudQuotaBytes || 524288000) / 1024 / 1024);
    const channel = values.update_channel || values.updateChannel || "stable";
    const selectedFeatures = values.features || [];
    const fixedValue = localDateTimeValue(values.fixed_expires_at || values.fixedExpiresAt);
    return `<div class="field-row license-duration-scope" data-license-duration-scope><label class="field"><span>授权期限</span><select name="durationUnit" data-license-duration-unit>
      <option value="day"${unit === "day" ? " selected" : ""}>按天</option><option value="month"${unit === "month" ? " selected" : ""}>按月</option><option value="year"${unit === "year" ? " selected" : ""}>按年</option><option value="fixed"${unit === "fixed" ? " selected" : ""}>自定义到期时间</option><option value="permanent"${unit === "permanent" ? " selected" : ""}>永久</option>
      </select><small>固定到期时间按绝对时间计算，未兑换卡密也会在该时间失效。</small></label><label class="field" data-duration-value-field><span>期限数量</span><input type="number" name="durationValue" min="1" max="120" value="${escapeHtml(values.duration_value || values.durationValue || 1)}" required></label><label class="field" data-fixed-expiry-field hidden><span>固定到期时间</span><input type="datetime-local" step="1" name="fixedExpiresAt" value="${escapeHtml(fixedValue)}"><small>若客户现有授权更晚，兑换时不会缩短已有授权。</small></label></div>
      <div class="field-row"><label class="field"><span>设备上限</span><input type="number" name="maxDevices" min="1" max="100" value="${escapeHtml(values.max_devices || values.maxDevices || 1)}" required></label><label class="field"><span>云空间（MB）</span><input type="number" name="quotaMb" min="10" max="102400" value="${escapeHtml(quotaMb)}" required></label></div>
      <label class="field"><span>更新渠道</span><select name="updateChannel"><option value="stable"${channel === "stable" ? " selected" : ""}>稳定版</option><option value="internal"${channel === "internal" ? " selected" : ""}>内测版</option></select></label>
      <label class="field"><span>授权功能</span>${featureChecks(selectedFeatures)}</label>`;
  }

  function licensePayload(data, existingFixedExpiresAt = null) {
    const durationUnit = String(data.get("durationUnit") || "month");
    const fixedRaw = String(data.get("fixedExpiresAt") || "").trim();
    if (durationUnit === "fixed") {
      if (!fixedRaw) throw new Error("请选择固定到期时间。");
      const fixed = new Date(fixedRaw);
      const unchangedExpired = existingFixedExpiresAt
        && Math.abs(fixed.getTime() - new Date(existingFixedExpiresAt).getTime()) < 1000;
      if (Number.isNaN(fixed.getTime()) || (fixed.getTime() <= Date.now() && !unchangedExpired)) throw new Error("固定到期时间必须晚于当前时间。");
    }
    return {
      durationUnit,
      durationValue: durationUnit === "fixed" || durationUnit === "permanent" ? 1 : Number(data.get("durationValue") || 1),
      fixedExpiresAt: durationUnit === "fixed" ? new Date(fixedRaw).toISOString() : null,
      maxDevices: Number(data.get("maxDevices") || 1),
      cloudQuotaBytes: Number(data.get("quotaMb") || 0) * 1024 * 1024,
      updateChannel: String(data.get("updateChannel") || "stable"),
      features: data.getAll("features").map(String)
    };
  }

  async function loadDashboard(token) {
    const payload = await request("/v1/seller/dashboard");
    if (token !== state.loadingToken) return;
    state.currentPayload = payload;
    sellerEmail.textContent = payload.seller?.email || "Cloudflare Access";
    const maxTrend = Math.max(1, ...payload.trends.flatMap((row) => [Number(row.created || 0), Number(row.redeemed || 0)]));
    const maxVersion = Math.max(1, ...payload.versions.map((row) => Number(row.devices || 0)));
    const trend = payload.trends.length ? payload.trends.map((row) => `<div class="trend-day"><div class="trend-bars"><span class="trend-bar ${scaleClass(row.created, maxTrend, "h")}" title="生成 ${number(row.created)}"></span><span class="trend-bar redeemed ${scaleClass(row.redeemed, maxTrend, "h")}" title="兑换 ${number(row.redeemed)}"></span></div><span class="trend-label">${escapeHtml(String(row.day || "").slice(5))}</span></div>`).join("") : emptyState("暂无趋势数据", "生成卡密后会显示最近 30 天趋势");
    const alerts = payload.alerts.length ? payload.alerts.map((row) => `<div class="alert-row"><div><strong>${escapeHtml(row.username)}</strong><small>${dateTime(row.expires_at)} 到期</small></div>${button("查看", "account-detail", { id: row.id, tone: "secondary", small: true })}</div>`).join("") : emptyState("30 天内无到期授权", "当前无需处理续期提醒");
    const versions = payload.versions.length ? payload.versions.map((row) => `<div class="version-row"><div><strong>${escapeHtml(row.app_version || "未知版本")}</strong><small>${number(row.devices)} 台活跃设备</small></div><div class="bar-track"><div class="bar-fill ${scaleClass(row.devices, maxVersion, "w")}"></div></div></div>`).join("") : emptyState("暂无版本数据", "设备激活后会显示版本分布");
    setContent(`${pageHead("运营概览", "聚焦授权有效性、兑换转化、设备活跃和备份健康", button("生成卡密", "batch-create", { icon: "plus" }))}
      <div class="metric-grid">
        <article class="metric-card"><div class="metric-top"><span>有效授权</span><span class="metric-icon">${icon("shield-check")}</span></div><div class="metric-value">${number(payload.licenses.active)}</div><div class="metric-note">即将到期 ${number(payload.licenses.expiring30)} 个</div></article>
        <article class="metric-card"><div class="metric-top"><span>可用卡密</span><span class="metric-icon green">${icon("key-round")}</span></div><div class="metric-value">${number(payload.keys.active)}</div><div class="metric-note">累计兑换 ${number(payload.keys.redeemed)} 个 · 已过期 ${number(payload.keys.expired)} 个</div></article>
        <article class="metric-card"><div class="metric-top"><span>活跃设备</span><span class="metric-icon amber">${icon("monitor-smartphone")}</span></div><div class="metric-value">${number(payload.devices.active)}</div><div class="metric-note">总设备 ${number(payload.devices.total)} 台</div></article>
        <article class="metric-card"><div class="metric-top"><span>云备份占用</span><span class="metric-icon red">${icon("database-backup")}</span></div><div class="metric-value">${bytes(payload.backups.stored_bytes)}</div><div class="metric-note">异常备份 ${number(payload.backups.unhealthy)} 个</div></article>
      </div>
      <div class="dashboard-grid"><section class="panel"><div class="panel-head"><h3>近 30 天卡密趋势</h3><span>蓝色生成 · 绿色兑换</span></div><div class="trend-chart">${trend}</div></section><section class="panel"><div class="panel-head"><h3>即将到期</h3><small>未来 30 天</small></div><div class="alert-list">${alerts}</div></section></div>
      <section class="panel"><div class="panel-head"><h3>客户端版本分布</h3><small>仅统计活跃设备</small></div><div class="version-list">${versions}</div></section>`);
  }

  function licenseFilters(key) {
    return state.filters[key] || (state.filters[key] = {});
  }

  async function loadLicenses(token) {
    const tab = state.licenseTab;
    const pageKey = `licenses-${tab}`;
    const page = state.pages[pageKey] || 1;
    const filters = licenseFilters(pageKey);
    let path;
    if (tab === "keys") path = `/v1/seller/license-keys${query({ ...filters, page, pageSize: 20 })}`;
    if (tab === "batches") path = `/v1/seller/license-key-batches${query({ ...filters, page, pageSize: 20 })}`;
    if (tab === "plans") path = `/v1/seller/license-plans${query({ ...filters, page, pageSize: 20 })}`;
    const payload = await request(path);
    if (token !== state.loadingToken) return;
    state.currentPayload = payload;
    const segments = `<div class="segmented" role="tablist"><button type="button" data-license-tab="keys" class="${tab === "keys" ? "active" : ""}">卡密</button><button type="button" data-license-tab="batches" class="${tab === "batches" ? "active" : ""}">生成批次</button><button type="button" data-license-tab="plans" class="${tab === "plans" ? "active" : ""}">授权方案</button></div>`;
    const actions = `${button("新建方案", "plan-create", { tone: "secondary", icon: "sliders-horizontal" })}${button("生成卡密", "batch-create", { icon: "plus" })}`;
    let toolbar = "";
    let table = "";
    if (tab === "keys") {
      toolbar = filterToolbar(pageKey, `<label class="field search-field"><span>搜索</span><div class="input-with-icon">${icon("search")}<input name="search" value="${escapeHtml(filters.search || "")}" placeholder="卡密尾号、标签、批次或客户"></div></label><label class="field"><span>状态</span><select name="status"><option value="">全部状态</option>${option("active", "可用", filters.status)}${option("redeemed", "已兑换", filters.status)}${option("expired", "已过期", filters.status)}${option("disabled", "已停用", filters.status)}</select></label><label class="field"><span>渠道</span><select name="channel"><option value="">全部渠道</option>${option("stable", "稳定版", filters.channel)}${option("internal", "内测版", filters.channel)}</select></label>`);
      table = payload.keys.length ? `<div class="data-surface"><div class="table-scroll"><table><thead><tr><th>卡密</th><th>标签 / 批次</th><th>授权规格</th><th>功能</th><th>状态</th><th>兑换客户</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${payload.keys.map((row) => { const status = row.effective_status || row.status; return `<tr><td class="code">${inlineAction(row.key_hint || "BM-...-未知", "key-detail", row.id)}</td><td><strong>${escapeHtml(row.label || "-")}</strong><br><small class="muted">${escapeHtml(row.batch_name || "单独生成")}</small></td><td>${duration(row)} · ${number(row.max_devices)} 台<br><small class="muted">${bytes(row.cloud_quota_bytes)} · ${escapeHtml(row.update_channel)}</small></td><td class="wrap">${escapeHtml(featureLabels(row.features))}</td><td>${statusBadge(status)}</td><td>${row.redeemed_account_id ? inlineAction(row.redeemed_by || "查看客户", "account-detail", row.redeemed_account_id) : "-"}</td><td>${dateTime(row.created_at)}</td><td class="actions-cell"><div class="row-actions">${row.status === "active" ? button("停用", "key-status", { id: row.id, tone: "warning", small: true }) : row.status === "disabled" ? button("启用", "key-status", { id: row.id, tone: "success", small: true }) : "-"}</div></td></tr>`; }).join("")}</tbody></table></div>${pagination(payload, pageKey)}</div>` : emptyState("没有匹配的卡密", "调整筛选条件或生成新的卡密");
    } else if (tab === "batches") {
      toolbar = filterToolbar(pageKey, `<label class="field search-field"><span>搜索批次</span><div class="input-with-icon">${icon("search")}<input name="search" value="${escapeHtml(filters.search || "")}" placeholder="批次、标签或方案名称"></div></label>`);
      table = payload.batches.length ? `<div class="data-surface"><div class="table-scroll"><table><thead><tr><th>批次</th><th>授权方案</th><th>数量</th><th>可用 / 已兑换 / 已过期 / 停用</th><th>创建人</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${payload.batches.map((row) => `<tr><td><strong>${escapeHtml(row.name)}</strong><br><small class="muted">${escapeHtml(row.label || "-")}</small></td><td>${escapeHtml(row.plan_name || "自定义参数")}</td><td class="numeric">${number(row.quantity)}</td><td>${number(row.active_count)} / ${number(row.redeemed_count)} / ${number(row.expired_count)} / ${number(row.disabled_count)}</td><td>${escapeHtml(row.created_by)}</td><td>${dateTime(row.created_at)}</td><td class="actions-cell">${Number(row.active_count || 0) > 0 ? button("停用剩余卡密", "batch-disable", { id: row.id, tone: "warning", small: true }) : "-"}</td></tr>`).join("")}</tbody></table></div>${pagination(payload, pageKey)}</div>` : emptyState("暂无生成批次", "批量生成卡密后会在此保留批次记录");
    } else {
      toolbar = filterToolbar(pageKey, `<label class="field search-field"><span>搜索方案</span><div class="input-with-icon">${icon("search")}<input name="search" value="${escapeHtml(filters.search || "")}" placeholder="方案名称或说明"></div></label><label class="field"><span>状态</span><select name="status"><option value="">全部状态</option>${option("enabled", "启用", filters.status)}${option("disabled", "停用", filters.status)}</select></label>`);
      table = payload.plans.length ? `<div class="data-surface"><div class="table-scroll"><table><thead><tr><th>方案名称</th><th>授权期限</th><th>设备 / 云空间</th><th>功能</th><th>渠道</th><th>状态</th><th>更新时间</th><th>操作</th></tr></thead><tbody>${payload.plans.map((row) => `<tr><td><strong>${escapeHtml(row.name)}</strong><br><small class="muted">${escapeHtml(row.description || "无说明")}</small></td><td>${duration(row)}</td><td>${number(row.max_devices)} 台 · ${bytes(row.cloud_quota_bytes)}</td><td class="wrap">${escapeHtml(featureLabels(row.features))}</td><td>${statusBadge(row.update_channel)}</td><td>${statusBadge(row.status)}</td><td>${dateTime(row.updated_at)}</td><td class="actions-cell">${button("编辑", "plan-edit", { id: row.id, tone: "secondary", small: true })}</td></tr>`).join("")}</tbody></table></div>${pagination(payload, pageKey)}</div>` : emptyState("暂无授权方案", "建立方案后可快速生成规格一致的卡密");
    }
    setContent(`${pageHead("卡密管理", "卡密明文只在生成成功后显示一次，请立即安全交付", actions)}${segments}${toolbar}${table}`);
  }

  function option(value, label, selected) {
    return `<option value="${escapeHtml(value)}"${String(selected || "") === value ? " selected" : ""}>${escapeHtml(label)}</option>`;
  }

  function filterToolbar(key, fields, extra = "") {
    return `<form class="toolbar" data-filter-key="${escapeHtml(key)}">${fields}<div class="toolbar-actions"><button type="submit" class="button secondary">${icon("search")}查询</button>${extra}</div></form>`;
  }

  async function fetchPlans() {
    return request("/v1/seller/license-plans?page=1&pageSize=100&status=enabled");
  }

  function openPlanDialog(plan = null) {
    openLayer({
      title: plan ? "编辑授权方案" : "新建授权方案",
      subtitle: "方案用于批量生成规格一致的卡密",
      body: `<div class="field-row"><label class="field"><span>方案名称</span><input name="name" maxlength="60" required value="${escapeHtml(plan?.name || "")}" placeholder="例如：标准年费版"></label><label class="field"><span>状态</span><select name="status"><option value="enabled"${plan?.status !== "disabled" ? " selected" : ""}>启用</option><option value="disabled"${plan?.status === "disabled" ? " selected" : ""}>停用</option></select></label></div><label class="field"><span>方案说明</span><textarea name="description" maxlength="240" placeholder="说明适用客户和授权范围">${escapeHtml(plan?.description || "")}</textarea></label>${licenseFields(plan || { features: ["desktop", "backup", "updates", "remoteDashboard"] })}<label class="field"><span>变更原因</span><textarea name="reason" maxlength="500" required placeholder="至少 3 个字符"></textarea></label>`,
      actions: `<button type="button" class="button secondary" data-layer-close>取消</button><button type="submit" class="button">保存方案</button>`,
      onSubmit: async (data) => {
        const payload = { name: String(data.get("name") || "").trim(), description: String(data.get("description") || "").trim(), status: String(data.get("status") || "enabled"), reason: String(data.get("reason") || "").trim(), ...licensePayload(data, plan?.fixed_expires_at || null) };
        if (payload.reason.length < 3) throw new Error("变更原因至少需要 3 个字符。");
        if (plan) {
          payload.expectedVersion = Number(plan.version);
          await request(`/v1/seller/license-plans/${encodeURIComponent(plan.id)}`, { method: "PATCH", body: JSON.stringify(payload) });
        } else {
          await request("/v1/seller/license-plans", { method: "POST", body: JSON.stringify(payload) });
        }
        closeLayer();
        toast(plan ? "授权方案已更新" : "授权方案已创建", "success");
        state.licenseTab = "plans";
        await loadCurrentView(false);
      }
    });
  }

  async function openBatchDialog() {
    const plansPayload = await fetchPlans();
    const planOptions = plansPayload.plans.map((plan) => `<option value="${escapeHtml(plan.id)}">${escapeHtml(plan.name)} · ${escapeHtml(duration(plan))} · ${number(plan.max_devices)} 台</option>`).join("");
    const layer = openLayer({
      title: "批量生成卡密",
      subtitle: "单批可生成 1 至 100 个，明文仅返回一次",
      wide: true,
      body: `<div class="notice warning"><strong>一次性明文提醒：</strong>生成成功后请立即复制或下载 CSV。关闭结果窗口后，系统无法再次找回完整卡密。</div>
        <div class="field-row"><label class="field"><span>批次名称</span><input name="name" maxlength="80" required value="卡密批次 ${new Date().toISOString().slice(0, 10)}"></label><label class="field"><span>生成数量</span><input name="count" type="number" min="1" max="100" value="1" required></label></div>
        <label class="field"><span>授权方案</span><select name="planId" id="batchPlan"><option value="">不使用方案，手动设置</option>${planOptions}</select><small>选择方案后使用方案当前快照，之后修改方案不会影响本批次。</small></label>
        <div id="batchCustomFields">${licenseFields({ features: ["desktop", "backup", "updates", "remoteDashboard"] })}</div>
        <label class="field"><span>卡密标签</span><input name="label" maxlength="120" placeholder="用于内部识别或渠道备注"></label>
        <label class="field"><span>生成原因</span><textarea name="reason" maxlength="500" required placeholder="例如：2026 年 7 月线下客户交付"></textarea></label>`,
      actions: `<button type="button" class="button secondary" data-layer-close>取消</button><button type="submit" class="button">${icon("key-round")}生成卡密</button>`,
      onSubmit: async (data) => {
        const reason = String(data.get("reason") || "").trim();
        if (reason.length < 3) throw new Error("生成原因至少需要 3 个字符。");
        const payload = { name: String(data.get("name") || "").trim(), label: String(data.get("label") || "").trim(), count: Number(data.get("count") || 1), planId: String(data.get("planId") || "") || undefined, reason, clientRequestId: crypto.randomUUID(), ...licensePayload(data) };
        const result = await request("/v1/seller/license-key-batches", { method: "POST", body: JSON.stringify(payload) });
        showBatchResult(result);
      }
    });
    const planSelect = layer.form.querySelector("#batchPlan");
    const custom = layer.form.querySelector("#batchCustomFields");
    const sync = () => {
      custom.hidden = Boolean(planSelect.value);
      custom.querySelectorAll("input,select").forEach((node) => {
        node.disabled = Boolean(planSelect.value);
        if (node.tagName === "SELECT") syncCustomSelect(node);
      });
      syncLicenseDurationFields(custom);
    };
    planSelect.addEventListener("change", sync);
    sync();
  }

  function csvCell(value) {
    let text = String(value ?? "");
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }

  function downloadText(name, text, type = "text/plain;charset=utf-8") {
    const blob = new Blob([text], { type });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  function showBatchResult(result) {
    const keys = Array.isArray(result.licenseKeys) ? result.licenseKeys : [];
    const csv = [`${csvCell("卡密")},${csvCell("提示")},${csvCell("批次")}`, ...keys.map((row) => `${csvCell(row.licenseKey)},${csvCell(row.hint)},${csvCell(result.batch?.name || "")}`)].join("\r\n");
    const layer = openLayer({
      title: `已生成 ${keys.length} 个卡密`,
      subtitle: "这是唯一一次显示完整卡密，请立即妥善保存",
      wide: true,
      body: `<div class="notice danger"><strong>关闭后不可恢复。</strong> 服务端只保存不可逆哈希和尾号提示，不保存卡密明文。</div><div class="result-keys">${keys.map((row) => `<div class="result-key"><span>${escapeHtml(row.licenseKey)}</span><button type="button" class="icon-button" data-copy-key="${escapeHtml(row.licenseKey)}" aria-label="复制此卡密" title="复制此卡密">${icon("copy")}</button></div>`).join("")}</div>`,
      actions: `<button type="button" class="button secondary" id="downloadBatchCsv">${icon("download")}下载 CSV</button><button type="button" class="button secondary" id="copyAllKeys">${icon("copy")}复制全部</button><button type="button" class="button" data-layer-close>我已保存，关闭</button>`,
      onClose: () => { state.licenseTab = "batches"; loadCurrentView(false).catch(showError); }
    });
    layer.scrim.querySelectorAll("[data-copy-key]").forEach((node) => node.addEventListener("click", async () => { await navigator.clipboard.writeText(node.dataset.copyKey); toast("卡密已复制", "success"); }));
    layer.scrim.querySelector("#copyAllKeys").addEventListener("click", async () => { await navigator.clipboard.writeText(keys.map((row) => row.licenseKey).join("\n")); toast("全部卡密已复制", "success"); });
    layer.scrim.querySelector("#downloadBatchCsv").addEventListener("click", () => downloadText(`license-batch-${result.batch?.id || Date.now()}.csv`, `\uFEFF${csv}`, "text/csv;charset=utf-8"));
  }

  async function loadAccounts(token) {
    const key = "accounts";
    const page = state.pages[key] || 1;
    const filters = licenseFilters(key);
    const payload = await request(`/v1/seller/accounts${query({ ...filters, page, pageSize: 20 })}`);
    if (token !== state.loadingToken) return;
    state.currentPayload = payload;
    const toolbar = filterToolbar(key, `<label class="field search-field"><span>搜索账号</span><div class="input-with-icon">${icon("search")}<input name="search" value="${escapeHtml(filters.search || "")}" placeholder="客户账号"></div></label><label class="field"><span>账号状态</span><select name="accountStatus"><option value="">全部状态</option>${option("active", "正常", filters.accountStatus)}${option("pending", "待授权", filters.accountStatus)}${option("suspended", "已暂停", filters.accountStatus)}</select></label><label class="field"><span>授权状态</span><select name="licenseStatus"><option value="">全部授权</option>${option("active", "有效", filters.licenseStatus)}${option("revoked", "已撤销", filters.licenseStatus)}${option("unlicensed", "未授权", filters.licenseStatus)}</select></label>`);
    const rows = payload.accounts.length ? `<div class="data-surface"><div class="table-scroll"><table><thead><tr><th>客户账号</th><th>绑定卡密</th><th>账号状态</th><th>授权</th><th>设备</th><th>云空间</th><th>渠道</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${payload.accounts.map((row) => `<tr><td><strong>${escapeHtml(row.username)}</strong></td><td>${row.latest_key_id ? `${inlineAction(row.latest_key_hint || "查看卡密", "key-detail", row.latest_key_id)}${Number(row.redemption_count || 0) > 1 ? `<small class="muted key-count">共 ${number(row.redemption_count)} 张</small>` : ""}` : "-"}</td><td>${statusBadge(row.status)}</td><td>${statusBadge(row.license_status || "unlicensed")}<br><small class="muted">${row.perpetual ? "永久" : dateTime(row.expires_at, true)}</small></td><td>${number(row.active_devices)} / ${number(row.max_devices)}</td><td>${bytes(row.backup_bytes)} / ${bytes(row.cloud_quota_bytes)}</td><td>${row.update_channel ? statusBadge(row.update_channel) : "-"}</td><td>${dateTime(row.created_at)}</td><td class="actions-cell"><div class="row-actions">${button("详情", "account-detail", { id: row.id, tone: "secondary", small: true })}${row.status === "suspended" ? button("恢复", "account-status", { id: row.id, tone: "success", small: true }) : button("暂停", "account-status", { id: row.id, tone: "warning", small: true })}</div></td></tr>`).join("")}</tbody></table></div>${pagination(payload, key)}</div>` : emptyState("没有匹配的客户账号", "客户注册后会显示在这里");
    setContent(`${pageHead("客户账号", "账号、授权、设备与备份信息集中查看")}${toolbar}${rows}`);
  }

  async function openKeyDetail(id) {
    const payload = await request(`/v1/seller/license-keys/${encodeURIComponent(id)}`);
    const key = payload.key;
    const account = payload.account;
    const accountSection = account ? `<section class="panel key-detail-account"><div class="panel-head"><h3>兑换客户</h3>${inlineAction("查看客户详情", "account-detail", account.id)}</div><div class="definition-grid"><div>客户账号</div><div><strong>${escapeHtml(account.username)}</strong></div><div>账号状态</div><div>${statusBadge(account.status)}</div><div>当前授权到期</div><div>${account.perpetual ? "永久授权" : dateTime(account.expires_at)}</div></div></section>` : `<div class="notice">该卡密尚未兑换，当前只显示脱敏提示和授权规格。</div>`;
    openLayer({
      title: key.key_hint || "卡密详情",
      subtitle: "服务端只保留不可逆哈希与脱敏提示，不显示卡密明文",
      drawer: true,
      body: `<div class="key-detail-hero"><span class="key-detail-mark">${icon("key-round")}</span><div><strong class="code">${escapeHtml(key.key_hint || "-")}</strong><small>${escapeHtml(key.label || key.batch_name || "单独生成")}</small></div>${statusBadge(key.effective_status || key.status)}</div><div class="definition-grid"><div>授权期限</div><div>${escapeHtml(duration(key))}</div><div>固定到期时间</div><div>${key.fixed_expires_at ? dateTime(key.fixed_expires_at) : "不适用"}</div><div>设备上限</div><div>${number(key.max_devices)} 台</div><div>云空间</div><div>${bytes(key.cloud_quota_bytes)}</div><div>授权功能</div><div>${escapeHtml(featureLabels(key.features))}</div><div>更新渠道</div><div>${statusBadge(key.update_channel)}</div><div>批次</div><div>${escapeHtml(key.batch_name || "单独生成")}</div><div>创建时间</div><div>${dateTime(key.created_at)}</div><div>兑换时间</div><div>${dateTime(key.redeemed_at)}</div></div>${accountSection}`,
      actions: `<button type="button" class="button secondary" data-layer-close>关闭</button>`
    });
  }

  async function openAccountDetail(id) {
    const payload = await request(`/v1/seller/accounts/${encodeURIComponent(id)}`);
    const account = payload.account;
    const deviceRows = payload.devices.length ? payload.devices.map((row) => `<div class="detail-row"><div><strong>${escapeHtml(row.name || row.id)}</strong><small>${escapeHtml(`${row.platform || "-"} ${row.arch || ""} · ${row.app_version || "-"}`)}</small></div>${statusBadge(row.status)}</div>`).join("") : `<span class="muted">暂无设备</span>`;
    const redemptionRows = payload.redemptions.length ? payload.redemptions.map((row) => `<div class="detail-row"><div><strong class="code">${inlineAction(row.key_hint || "-", "key-detail", row.id)}</strong><small>${escapeHtml(row.batch_name || row.label || "单独生成")} · ${escapeHtml(duration(row))}</small></div><span>${dateTime(row.redeemed_at)}</span></div>`).join("") : `<span class="muted">暂无兑换记录</span>`;
    const layer = openLayer({
      title: account.username,
      subtitle: `账号 ID：${account.id}`,
      drawer: true,
      body: `<div class="definition-grid"><div>账号状态</div><div>${statusBadge(account.status)}</div><div>授权状态</div><div>${statusBadge(account.license_status || "unlicensed")}</div><div>到期时间</div><div>${account.perpetual ? "永久授权" : dateTime(account.expires_at)}</div><div>设备上限</div><div>${number(account.max_devices)} 台</div><div>云空间</div><div>${bytes(account.cloud_quota_bytes)}</div><div>功能</div><div>${escapeHtml(featureLabels(account.features))}</div><div>更新渠道</div><div>${escapeHtml(account.update_channel || "-")}</div><div>凭据状态</div><div>${account.must_change_password ? `临时密码待修改（截止 ${dateTime(account.credential_reset_expires_at)}）` : "正常"}</div></div>
        <section class="panel"><div class="panel-head"><h3>设备</h3><small>${number(payload.devices.length)} 台</small></div><div class="detail-list">${deviceRows}</div></section>
        <section class="panel"><div class="panel-head"><h3>卡密兑换</h3><small>${number(payload.redemptions.length)} 条</small></div><div class="detail-list">${redemptionRows}</div></section>
        <section class="panel"><div class="panel-head"><h3>云备份</h3></div><div class="definition-grid"><div>备份数量</div><div>${number(payload.backup?.count)}</div><div>占用空间</div><div>${bytes(payload.backup?.stored_bytes)}</div><div>最近备份</div><div>${dateTime(payload.backup?.latest_at)}</div></div></section>`,
      actions: `<button type="button" class="button secondary" data-layer-close>关闭</button>${button("重置登录凭据", "credential-reset", { id: account.id, tone: "warning" })}${account.license_status && account.license_status !== "revoked" ? button("调整授权", "license-adjust", { id: account.id, tone: "secondary" }) : ""}${account.license_status && account.license_status !== "revoked" ? button("撤销授权", "license-revoke", { id: account.id, tone: "danger" }) : ""}`
    });
    layer.scrim.dataset.accountPayload = JSON.stringify(account);
  }

  function showCredentialResetResult(result) {
    const layer = openLayer({
      title: "客户登录凭据已重置",
      subtitle: "旧密码、旧恢复码、旧密保和旧云会话已经失效；以下内容只显示这一次",
      wide: true,
      body: `<div class="notice danger"><strong>请立即通过安全渠道交给客户。</strong>临时密码有效期 24 小时，客户首次登录后必须修改密码。关闭后系统不会再次显示这两个凭据。</div><div class="definition-grid"><div>客户账号</div><div>${escapeHtml(result.account?.username || "-")}</div><div>临时密码</div><div><code>${escapeHtml(result.temporaryPassword || "-")}</code> <button type="button" class="button secondary" data-copy-secret="${escapeHtml(result.temporaryPassword || "")}">复制</button></div><div>新恢复码</div><div><code>${escapeHtml(result.recoveryCode || "-")}</code> <button type="button" class="button secondary" data-copy-secret="${escapeHtml(result.recoveryCode || "")}">复制</button></div><div>临时密码截止</div><div>${dateTime(result.expiresAt)}</div></div>`,
      actions: `<button type="button" class="button" data-layer-close>我已安全保存</button>`
    });
    layer.scrim.querySelectorAll("[data-copy-secret]").forEach((node) => node.addEventListener("click", async () => {
      await navigator.clipboard.writeText(node.dataset.copySecret || "");
      toast("凭据已复制，请立即通过安全渠道发送", "success");
    }));
  }

  function openLicenseAdjust(account) {
    const initialExpiryValue = localDateTimeValue(account.expires_at);
    openLayer({
      title: `调整 ${account.username} 的授权`,
      subtitle: `当前版本 ${account.version}，所有调整都会保留审计记录`,
      body: `<div class="notice">设备上限不能低于当前活跃设备数；永久授权不能直接改回临时授权。</div>${account.perpetual ? "" : `<label class="field"><span>到期时间</span><input type="datetime-local" step="1" name="expiresAt" value="${escapeHtml(initialExpiryValue)}"></label>`}<div class="field-row"><label class="field"><span>设备上限</span><input type="number" name="maxDevices" min="1" max="100" value="${escapeHtml(account.max_devices || 1)}" required></label><label class="field"><span>云空间（MB）</span><input type="number" name="quotaMb" min="10" max="102400" value="${Math.round(Number(account.cloud_quota_bytes || 0) / 1024 / 1024)}" required></label></div><label class="field"><span>更新渠道</span><select name="updateChannel"><option value="stable"${account.update_channel === "stable" ? " selected" : ""}>稳定版</option><option value="internal"${account.update_channel === "internal" ? " selected" : ""}>内测版</option></select></label><label class="field"><span>授权功能</span>${featureChecks(account.features)}</label><label class="field"><span>调整原因</span><textarea name="reason" maxlength="500" required></textarea></label>`,
      actions: `<button type="button" class="button secondary" data-layer-close>取消</button><button type="submit" class="button">保存调整</button>`,
      onSubmit: async (data) => {
        const reason = String(data.get("reason") || "").trim();
        if (reason.length < 3) throw new Error("调整原因至少需要 3 个字符。");
        const payload = { expectedVersion: Number(account.version), maxDevices: Number(data.get("maxDevices")), cloudQuotaBytes: Number(data.get("quotaMb")) * 1024 * 1024, updateChannel: String(data.get("updateChannel")), features: data.getAll("features").map(String), reason };
        const expiryValue = String(data.get('expiresAt') || '').trim();
        // A change to another field must not round or reinterpret the exact
        // stored expiry, including milliseconds and daylight-saving overlaps.
        if (!account.perpetual && expiryValue && new Date(expiryValue).getTime() !== new Date(initialExpiryValue).getTime()) {
          payload.expiresAt = new Date(expiryValue).toISOString();
        }
        await request(`/v1/seller/accounts/${encodeURIComponent(account.id)}/license`, { method: "PATCH", body: JSON.stringify(payload) });
        closeLayer(); toast("客户授权已调整", "success"); await loadCurrentView(false);
      }
    });
  }

  async function loadDevices(token) {
    const key = "devices";
    const page = state.pages[key] || 1;
    const filters = licenseFilters(key);
    const payload = await request(`/v1/seller/devices${query({ ...filters, page, pageSize: 20 })}`);
    if (token !== state.loadingToken) return;
    state.currentPayload = payload;
    const toolbar = filterToolbar(key, `<label class="field search-field"><span>搜索设备</span><div class="input-with-icon">${icon("search")}<input name="search" value="${escapeHtml(filters.search || "")}" placeholder="设备名、安装 ID、账号或版本"></div></label><label class="field"><span>状态</span><select name="status"><option value="">全部状态</option>${option("active", "活跃", filters.status)}${option("deactivated", "已解绑", filters.status)}${option("revoked", "已撤销", filters.status)}</select></label>`);
    const rows = payload.devices.length ? `<div class="data-surface"><div class="table-scroll"><table><thead><tr><th>设备</th><th>客户账号</th><th>系统</th><th>客户端版本</th><th>状态</th><th>激活时间</th><th>最后在线</th><th>操作</th></tr></thead><tbody>${payload.devices.map((row) => `<tr><td><strong>${escapeHtml(row.name || "未命名设备")}</strong><br><small class="code muted">${escapeHtml(row.install_id)}</small></td><td>${escapeHtml(row.username)}</td><td>${escapeHtml(`${row.platform || "-"} ${row.arch || ""}`)}</td><td>${escapeHtml(row.app_version || "-")}</td><td>${statusBadge(row.status)}</td><td>${dateTime(row.activated_at)}</td><td>${dateTime(row.last_seen_at)}</td><td class="actions-cell">${row.status === "active" ? button("解绑", "device-deactivate", { id: row.id, tone: "warning", small: true }) : "-"}</td></tr>`).join("")}</tbody></table></div>${pagination(payload, key)}</div>` : emptyState("没有匹配的设备", "客户激活设备后会显示在这里");
    setContent(`${pageHead("设备管理", "解绑设备会立即使当前设备授权失效")}${toolbar}${rows}`);
  }

  async function openBackupGroup(accountId, username, page = 1) {
    const requestToken = ++backupGroupRequest;
    const filters = licenseFilters("backups");
    const payload = await request(`/v1/seller/accounts/${encodeURIComponent(accountId)}/backups${query({ ...filters, page, pageSize: 20 })}`);
    if (requestToken !== backupGroupRequest) return;
    const rows = payload.backups || [];
    const layer = openLayer({
      title: `${username} 的云备份`,
      subtitle: `共 ${number(payload.total ?? rows.length)} 份；设备作为客户组内第二层分类`,
      wide: true,
      body: rows.length ? `<div class="table-scroll"><table><thead><tr><th>设备</th><th>业务日期</th><th>版本 / Schema</th><th>容量</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${rows.map((row) => `<tr><td><strong>${escapeHtml(row.device_name || row.install_id || "-")}</strong><br><small class="code muted">${escapeHtml(row.install_id || "")}</small></td><td>${escapeHtml(row.local_date)}</td><td>${escapeHtml(row.app_version)} / ${number(row.schema_version)}</td><td>${bytes(row.stored_bytes)}<br><small class="muted">原始 ${bytes(row.original_bytes)}</small></td><td>${statusBadge(row.health_status)}</td><td>${dateTime(row.created_at)}</td><td class="actions-cell"><div class="row-actions">${button("下载", "backup-download", { id: row.id, tone: "secondary", small: true })}${button("恢复包", "backup-package", { id: row.id, tone: "secondary", small: true })}${row.key_version !== payload.currentBackupKeyVersion ? button("更新密钥", "backup-rewrap", { id: row.id, tone: "warning", small: true }) : ""}</div></td></tr>`).join("")}</tbody></table></div>${pagination(payload, 'backup-group')}` : emptyState("该客户暂无匹配备份", "调整筛选条件后重试"),
      actions: `<button type="button" class="button secondary" data-layer-close>关闭</button>`
    });
    layer.scrim.querySelectorAll('[data-page-key="backup-group"]').forEach(node => node.addEventListener('click', () => {
      if (!node.disabled) openBackupGroup(accountId, username, Number(node.dataset.page)).catch(showError);
    }));
    layer.scrim.querySelectorAll("[data-action]").forEach((node) => node.addEventListener("click", async () => {
      const action = node.dataset.action;
      const id = node.dataset.id;
      if (action === "backup-download") return promptReason({ title: "下载明文数据库", description: "这是高敏感操作，文件包含客户完整业务数据。", confirmLabel: "确认下载", danger: true, onConfirm: (reason) => downloadBackup(id, reason) });
      if (action === "backup-package") return promptReason({ title: "生成一次性恢复包", description: "恢复包 24 小时有效且只能使用一次。", confirmLabel: "生成恢复包", onConfirm: async (reason) => { const response = await request(`/v1/seller/backups/${encodeURIComponent(id)}/restore-package`, { method: "POST", body: JSON.stringify({ reason }), raw: true }); await downloadResponse(response, `business-manager-${id}.bmrestore`); } });
      if (action === "backup-rewrap") return promptReason({ title: "更新备份密钥", description: "只重新包装数据密钥，不下载或重写客户数据库内容。", confirmLabel: "确认更新", onConfirm: async (reason) => { await request(`/v1/seller/backups/${encodeURIComponent(id)}/rewrap`, { method: "POST", body: JSON.stringify({ reason }) }); toast("备份密钥已更新", "success"); closeLayer(); } });
    }));
  }

  async function loadBackups(token) {
    const key = "backups";
    const page = state.pages[key] || 1;
    const filters = licenseFilters(key);
    const payload = await request(`/v1/seller/backups${query({ ...filters, groupBy: "account", page, pageSize: 20 })}`);
    if (token !== state.loadingToken) return;
    state.currentPayload = payload;
    const toolbar = filterToolbar(key, `<label class="field search-field"><span>搜索备份</span><div class="input-with-icon">${icon("search")}<input name="search" value="${escapeHtml(filters.search || "")}" placeholder="客户、设备或安装 ID"></div></label><label class="field"><span>健康状态</span><select name="health"><option value="">全部状态</option>${option("healthy", "正常", filters.health)}${option("invalid", "异常", filters.health)}</select></label><label class="field"><span>密钥版本</span><input name="keyVersion" value="${escapeHtml(filters.keyVersion || "")}" placeholder="例如 backup-v1"></label>`);
    const groups = payload.groups || [];
    const rows = groups.length ? `<div class="data-surface"><div class="backup-account-groups">${groups.map((row) => `<article class="backup-account-group"><div><strong>${escapeHtml(row.username)}</strong><small>${number(row.backupCount)} 份备份 · ${bytes(row.storedBytes)} · ${number(row.deviceCount)} 台设备 · 最近 ${dateTime(row.latestAt)}</small></div><button type="button" class="button secondary" data-backup-account="${escapeHtml(row.accountId)}" data-backup-username="${escapeHtml(row.username)}">展开明细</button></article>`).join("")}</div>${pagination({ total: payload.totalGroups || 0, page: payload.page || page, pageSize: payload.pageSize || 20 }, key)}</div>` : emptyState("没有匹配的云备份", "客户完成云备份后会显示在这里");
    setContent(`${pageHead("云备份", "明文下载、恢复包和密钥更新均属于敏感操作")}${toolbar}${rows}`);
    content.querySelectorAll("[data-backup-account]").forEach((node) => node.addEventListener("click", () => openBackupGroup(node.dataset.backupAccount, node.dataset.backupUsername).catch(showError)));
  }

  async function downloadBackup(id, reason) {
    await request('/v1/seller/reauth-status');
    const link = document.createElement('a');
    link.href = `${apiBase}/v1/seller/backups/${encodeURIComponent(id)}/download?reason=${encodeURIComponent(reason)}`;
    link.download = `customer-backup-${id}.sqlite`;
    document.body.append(link); link.click(); link.remove();
  }

  async function downloadResponse(response, fallbackName) {
    const blob = await response.blob();
    const disposition = response.headers.get("content-disposition") || "";
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = match?.[1] || fallbackName;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  async function loadReleases(token) {
    const key = "releases";
    const page = state.pages[key] || 1;
    const filters = licenseFilters(key);
    const payload = await request(`/v1/seller/releases${query({ ...filters, page, pageSize: 20 })}`);
    if (token !== state.loadingToken) return;
    state.currentPayload = payload;
    const toolbar = filterToolbar(key, `<label class="field"><span>更新渠道</span><select name="channel"><option value="">全部渠道</option>${option("stable", "稳定版", filters.channel)}${option("internal", "内测版", filters.channel)}</select></label>`);
    const rows = payload.releases.length ? `<div class="data-surface"><div class="table-scroll"><table><thead><tr><th>版本</th><th>渠道</th><th>平台</th><th>最低支持版本</th><th>更新策略</th><th>文件大小</th><th>发布说明</th><th>发布时间</th></tr></thead><tbody>${payload.releases.map((row) => `<tr><td><strong>${escapeHtml(row.version)}</strong></td><td>${statusBadge(row.channel)}</td><td>${escapeHtml(`${row.platform} ${row.arch}`)}</td><td>${escapeHtml(row.minimum_supported_version || "-")}</td><td>${row.mandatory ? '<span class="badge warning">强制更新</span>' : "普通更新"}</td><td>${bytes(row.file_size)}</td><td class="wrap">${escapeHtml(row.notes || "-")}</td><td>${dateTime(row.published_at)}</td></tr>`).join("")}</tbody></table></div>${pagination(payload, key)}</div>` : emptyState("暂无客户端版本", "通过发布流水线上传版本后会显示在这里");
    setContent(`${pageHead("版本与客户端", "版本发布仍由受保护的自动化流水线完成，本页只读")}${toolbar}${rows}`);
  }

  const actionLabels = {
    "license-plan-created": "创建授权方案", "license-plan-updated": "更新授权方案", "license-batch-created": "生成卡密批次",
    "license-batch-disabled": "停用卡密批次", "license-key-disabled": "停用卡密", "license-key-enabled": "启用卡密",
    "account-suspended": "暂停客户账号", "account-reactivated": "恢复客户账号", "license-adjusted": "调整客户授权", "account-credentials-reset": "重置客户登录凭据",
    "license-revoked": "撤销客户授权", "device-deactivated": "解绑设备", "backup-plaintext-download": "下载明文备份",
    "backup-restore-package-created": "生成恢复包", "backup-key-rewrapped": "更新备份密钥", "release-published": "发布客户端版本"
  };

  async function loadAudit(token) {
    const key = "audit";
    const page = state.pages[key] || 1;
    const filters = licenseFilters(key);
    const payload = await request(`/v1/seller/audit${query({ ...filters, page, pageSize: 20 })}`);
    if (token !== state.loadingToken) return;
    state.currentPayload = payload;
    const toolbar = filterToolbar(key, `<label class="field search-field"><span>搜索日志</span><div class="input-with-icon">${icon("search")}<input name="search" value="${escapeHtml(filters.search || "")}" placeholder="操作人、客户、原因或目标 ID"></div></label><label class="field"><span>动作代码</span><input name="action" value="${escapeHtml(filters.action || "")}" placeholder="例如 license-adjusted"></label>`, button("导出 CSV", "audit-export", { tone: "secondary", icon: "download" }));
    const rows = payload.audit.length ? `<div class="data-surface"><div class="table-scroll"><table><thead><tr><th>时间</th><th>操作</th><th>操作人</th><th>目标</th><th>客户</th><th>原因</th><th>来源 IP</th><th>详情</th></tr></thead><tbody>${payload.audit.map((row) => `<tr><td>${dateTime(row.created_at)}</td><td><strong>${escapeHtml(actionLabels[row.action] || row.action)}</strong><br><small class="code muted">${escapeHtml(row.action)}</small></td><td>${escapeHtml(row.seller_email)}</td><td>${escapeHtml(row.target_type || "-")}<br><small class="code muted">${escapeHtml(row.target_id || "-")}</small></td><td>${escapeHtml(row.username || "-")}</td><td class="wrap">${escapeHtml(row.reason || "-")}</td><td class="code">${escapeHtml(row.ip || "-")}</td><td class="actions-cell">${button("查看", "audit-detail", { id: row.id, tone: "secondary", small: true })}</td></tr>`).join("")}</tbody></table></div>${pagination(payload, key)}</div>` : emptyState("没有匹配的操作日志", "调整筛选条件后重试");
    setContent(`${pageHead("操作日志", "所有高风险操作必须说明原因并保留前后变化")}${toolbar}${rows}`);
  }

  async function exportAudit() {
    const filters = licenseFilters("audit");
    const all = [];
    let page = 1;
    let total = 0;
    do {
      const payload = await request(`/v1/seller/audit${query({ ...filters, page, pageSize: 100 })}`);
      all.push(...payload.audit);
      total = Number(payload.total || 0);
      page += 1;
    } while (all.length < total);
    const header = ["时间", "动作", "动作代码", "操作人", "目标类型", "目标 ID", "客户", "原因", "来源 IP", "详情 JSON"];
    const csv = [header.map(csvCell).join(","), ...all.map((row) => [row.created_at, actionLabels[row.action] || row.action, row.action, row.seller_email, row.target_type, row.target_id, row.username, row.reason, row.ip, JSON.stringify(row.detail || {})].map(csvCell).join(","))].join("\r\n");
    downloadText(`seller-audit-${new Date().toISOString().slice(0, 10)}.csv`, `\uFEFF${csv}`, "text/csv;charset=utf-8");
    toast(`已导出 ${number(all.length)} 条日志`, "success");
  }

  async function loadSystem(token) {
    const payload = await request("/v1/seller/system");
    if (token !== state.loadingToken) return;
    state.currentPayload = payload;
    sellerEmail.textContent = payload.sellerEmail || "Cloudflare Access";
    environmentLabel.textContent = payload.environment || "unknown";
    environmentDot.className = `environment-dot ${payload.environment === "production" ? "production" : "staging"}`;
    setContent(`${pageHead("系统状态", "运行参数仅用于核对，不在控制台直接修改")}
      <div class="metric-grid"><article class="metric-card"><div class="metric-top"><span>Cloudflare Worker</span><span class="metric-icon green">${icon("cloud-check")}</span></div><div class="metric-value metric-status-value">服务正常</div><div class="metric-note">当前环境 ${escapeHtml(payload.environment)}</div></article><article class="metric-card"><div class="metric-top"><span>D1 数据库</span><span class="metric-icon green">${icon("server")}</span></div><div class="metric-value metric-status-value">${payload.database ? "连接正常" : "连接异常"}</div><div class="metric-note">关系数据权威源</div></article><article class="metric-card"><div class="metric-top"><span>授权签名密钥</span><span class="metric-icon">${icon("file-key")}</span></div><div class="metric-value metric-key-value code">${escapeHtml(payload.licenseSigningKeyId || "-")}</div><div class="metric-note">Ed25519 授权签名</div></article><article class="metric-card"><div class="metric-top"><span>备份密钥</span><span class="metric-icon amber">${icon("database-backup")}</span></div><div class="metric-value metric-key-value code">${escapeHtml(payload.backupKeyId || "-")}</div><div class="metric-note">R2 加密备份</div></article></div>
      <section class="panel"><div class="panel-head"><h3>运行配置</h3><small>敏感密钥内容不会显示</small></div><div class="definition-grid"><div>卖方账号</div><div>${escapeHtml(payload.sellerEmail)}</div><div>离线授权期限</div><div>${number(payload.offlineLeaseDays)} 天</div><div>默认云空间</div><div>${bytes(payload.defaultCloudQuotaBytes)}</div><div>管理端 API</div><div class="code">${escapeHtml(apiBase || location.origin)}</div></div></section>`);
  }

  const loaders = { dashboard: loadDashboard, licenses: loadLicenses, accounts: loadAccounts, devices: loadDevices, backups: loadBackups, releases: loadReleases, audit: loadAudit, system: loadSystem };

  async function loadCurrentView(showLoading = true) {
    const token = ++state.loadingToken;
    if (showLoading) setLoading();
    try {
      await loaders[state.view](token);
      if (token !== state.loadingToken) return;
      serviceDot.className = "online";
      serviceStatus.textContent = "服务正常";
    } catch (error) {
      if (token !== state.loadingToken) return;
      serviceDot.className = "";
      serviceStatus.textContent = "连接异常";
      setContent(`<div class="error-state">${icon("circle-x")}<strong>${escapeHtml(error.message || "页面加载失败")}</strong><span>${escapeHtml(error.code || "REQUEST_FAILED")}</span>${button("重新加载", "reload", { tone: "secondary", icon: "refresh-cw" })}</div>`);
    }
  }

  function navigate(view, replace = false) {
    if (!viewMeta[view]) view = "dashboard";
    state.view = view;
    setPageMeta(view);
    closeSidebar();
    const hash = `#/${view}`;
    if (replace) history.replaceState(null, "", hash); else if (location.hash !== hash) history.pushState(null, "", hash);
    loadCurrentView().catch(showError);
    content.focus({ preventScroll: true });
  }

  async function health() {
    try {
      const response = await fetch(`${apiBase}/health`, { credentials: "include" });
      if (!response.ok) throw new Error("unavailable");
      serviceDot.className = "online";
      serviceStatus.textContent = "服务正常";
    } catch (_error) {
      serviceDot.className = "";
      serviceStatus.textContent = "连接异常";
    }
  }

  document.addEventListener("click", (event) => {
    if (!event.target.closest(".select-control")) closeCustomSelects();
  });
  document.querySelectorAll(".nav-item").forEach((node) => node.addEventListener("click", () => navigate(node.dataset.view)));
  document.getElementById("menuButton").addEventListener("click", () => { sidebar.classList.add("open"); sidebarScrim.hidden = false; });
  sidebarScrim.addEventListener("click", closeSidebar);
  document.getElementById("refreshButton").addEventListener("click", () => loadCurrentView().catch(showError));
  window.addEventListener("popstate", () => navigate(location.hash.replace(/^#\//, "") || "dashboard", true));
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const reauthCancel = document.querySelector("[data-reauth-cancel]");
    if (reauthCancel) reauthCancel.click();
    else if (layerRoot.firstChild) closeLayer();
    else closeSidebar();
  });

  content.addEventListener("submit", (event) => {
    const form = event.target.closest("[data-filter-key]");
    if (!form) return;
    event.preventDefault();
    const values = {};
    new FormData(form).forEach((value, key) => { values[key] = String(value).trim(); });
    state.filters[form.dataset.filterKey] = values;
    state.pages[form.dataset.filterKey] = 1;
    loadCurrentView().catch(showError);
  });

  content.addEventListener("click", async (event) => {
    const pageButton = event.target.closest("[data-page-key]");
    if (pageButton && !pageButton.disabled) {
      state.pages[pageButton.dataset.pageKey] = Number(pageButton.dataset.page);
      await loadCurrentView();
      return;
    }
    const tab = event.target.closest("[data-license-tab]");
    if (tab) { state.licenseTab = tab.dataset.licenseTab; await loadCurrentView(false); return; }
    const actionNode = event.target.closest("[data-action]");
    if (!actionNode) return;
    const action = actionNode.dataset.action;
    const id = actionNode.dataset.id;
    try {
      if (action === "reload") return loadCurrentView();
      if (action === "batch-create") return openBatchDialog();
      if (action === "plan-create") return openPlanDialog();
      if (action === "plan-edit") return openPlanDialog(state.currentPayload.plans.find((row) => row.id === id));
      if (action === "key-detail") return openKeyDetail(id);
      if (action === "key-status") {
        const row = state.currentPayload.keys.find((item) => item.id === id);
        const desired = row.status === "active" ? "disabled" : "active";
        return promptReason({ title: desired === "disabled" ? "停用卡密" : "重新启用卡密", description: `${row.key_hint} · ${row.label || "无标签"}`, confirmLabel: desired === "disabled" ? "确认停用" : "确认启用", danger: desired === "disabled", onConfirm: async (reason) => { await request(`/v1/seller/license-keys/${encodeURIComponent(id)}/status`, { method: "PATCH", body: JSON.stringify({ status: desired, reason }) }); toast(desired === "disabled" ? "卡密已停用" : "卡密已启用", "success"); await loadCurrentView(false); } });
      }
      if (action === "batch-disable") return promptReason({ title: "停用批次剩余卡密", description: "只停用本批次中尚未兑换的可用卡密，已兑换授权不受影响。", confirmLabel: "确认停用", danger: true, onConfirm: async (reason) => { const result = await request(`/v1/seller/license-key-batches/${encodeURIComponent(id)}/disable`, { method: "POST", body: JSON.stringify({ reason }) }); toast(`已停用 ${number(result.disabled)} 个卡密`, "success"); await loadCurrentView(false); } });
      if (action === "account-detail") return openAccountDetail(id);
      if (action === "account-status") {
        const row = state.currentPayload.accounts.find((item) => item.id === id);
        const desired = row.status === "suspended" ? "active" : "suspended";
        return promptReason({ title: desired === "suspended" ? "暂停客户账号" : "恢复客户账号", description: desired === "suspended" ? "暂停后现有云会话立即失效。" : "恢复后客户可以重新登录。", confirmLabel: desired === "suspended" ? "确认暂停" : "确认恢复", danger: desired === "suspended", onConfirm: async (reason) => { await request(`/v1/seller/accounts/${encodeURIComponent(id)}/status`, { method: "PATCH", body: JSON.stringify({ status: desired, expectedStatus: row.status, reason }) }); toast(desired === "suspended" ? "客户账号已暂停" : "客户账号已恢复", "success"); await loadCurrentView(false); } });
      }
      if (action === "device-deactivate") return promptReason({ title: "解绑设备", description: "解绑后该设备授权立即失效，客户可在设备额度内重新激活。", confirmLabel: "确认解绑", danger: true, onConfirm: async (reason) => { await request(`/v1/seller/devices/${encodeURIComponent(id)}/deactivate`, { method: "POST", body: JSON.stringify({ reason }) }); toast("设备已解绑", "success"); await loadCurrentView(false); } });
      if (action === "backup-download") return promptReason({ title: "下载明文数据库", description: "这是高敏感操作，文件包含客户完整业务数据。", confirmLabel: "确认下载", danger: true, onConfirm: async (reason) => { await downloadBackup(id, reason); toast("备份下载已开始", "success"); } });
      if (action === "backup-package") return promptReason({ title: "生成一次性恢复包", description: "恢复包 24 小时有效且只能使用一次。", confirmLabel: "生成恢复包", onConfirm: async (reason) => { const response = await request(`/v1/seller/backups/${encodeURIComponent(id)}/restore-package`, { method: "POST", body: JSON.stringify({ reason }), raw: true }); await downloadResponse(response, `business-manager-${id}.bmrestore`); toast("恢复包已生成", "success"); } });
      if (action === "backup-rewrap") return promptReason({ title: "更新备份密钥", description: "只重新包装数据密钥，不下载或重写客户数据库内容。", confirmLabel: "确认更新", onConfirm: async (reason) => { await request(`/v1/seller/backups/${encodeURIComponent(id)}/rewrap`, { method: "POST", body: JSON.stringify({ reason }) }); toast("备份密钥已更新", "success"); await loadCurrentView(false); } });
      if (action === "audit-detail") {
        const row = state.currentPayload.audit.find((item) => item.id === id);
        return openLayer({ title: actionLabels[row.action] || row.action, subtitle: `${dateTime(row.created_at)} · ${row.seller_email}`, wide: true, body: `<div class="definition-grid"><div>动作代码</div><div class="code">${escapeHtml(row.action)}</div><div>操作原因</div><div>${escapeHtml(row.reason || "-")}</div><div>目标</div><div>${escapeHtml(`${row.target_type || "-"} / ${row.target_id || "-"}`)}</div><div>客户账号</div><div>${escapeHtml(row.username || row.account_id || "-")}</div><div>来源 IP</div><div class="code">${escapeHtml(row.ip || "-")}</div></div><h3>原始操作详情</h3><pre class="json-block">${escapeHtml(JSON.stringify(row.detail || {}, null, 2))}</pre>`, actions: `<button type="button" class="button" data-layer-close>关闭</button>` });
      }
      if (action === "audit-export") return exportAudit();
    } catch (error) { showError(error); }
  });

  layerRoot.addEventListener("click", async (event) => {
    const actionNode = event.target.closest("[data-action]");
    if (!actionNode) return;
    const id = actionNode.dataset.id;
    if (actionNode.dataset.action === "key-detail") {
      await openKeyDetail(id);
      return;
    }
    if (actionNode.dataset.action === "account-detail") {
      await openAccountDetail(id);
      return;
    }
    if (actionNode.dataset.action === "license-adjust") {
      const payload = JSON.parse(event.target.closest(".drawer-scrim")?.dataset.accountPayload || "{}");
      openLicenseAdjust(payload);
    }
    if (actionNode.dataset.action === "credential-reset") {
      const payload = JSON.parse(event.target.closest(".drawer-scrim")?.dataset.accountPayload || "{}");
      return promptReason({
        title: "重置客户登录凭据",
        description: "旧密码、旧恢复码、旧密保和所有旧云会话会立即失效；新凭据只显示一次。新客户端会在首次改密时重新设置密保。",
        confirmLabel: "生成一次性凭据",
        danger: true,
        onConfirm: async (reason) => {
          const result = await request(`/v1/seller/accounts/${encodeURIComponent(id)}/credentials/reset`, {
            method: "POST", body: JSON.stringify({ reason })
          });
          closeLayer();
          showCredentialResetResult(result);
        }
      });
    }
    if (actionNode.dataset.action === "license-revoke") {
      const payload = JSON.parse(event.target.closest(".drawer-scrim")?.dataset.accountPayload || "{}");
      promptReason({ title: "撤销客户授权", description: "撤销后所有设备和云会话立即失效，不能直接恢复。", confirmLabel: "确认撤销", danger: true, onConfirm: async (reason) => { await request(`/v1/seller/accounts/${encodeURIComponent(id)}/revoke`, { method: "POST", body: JSON.stringify({ reason }) }); closeLayer(); toast("客户授权已撤销", "success"); await loadCurrentView(false); } });
      if (!payload.id) showError(new Error("客户信息已过期，请刷新后重试。"));
    }
  });

  const initialView = location.hash.replace(/^#\//, "");
  health();
  navigate(viewMeta[initialView] ? initialView : "dashboard", true);
})();
