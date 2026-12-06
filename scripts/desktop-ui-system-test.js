const fs = require("fs");
const path = require("path");
const { uniqueTestDir, removeDir, withTimeout } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); } catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

function assert(condition, message, detail = null) {
  if (!condition) throw new Error(`${message}${detail ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const userData = uniqueTestDir("test-user-data-desktop-ui-system");
const chromeData = uniqueTestDir("test-user-data-desktop-ui-system-chrome");
const screenshotDir = String(process.env.BUSINESS_MANAGER_DESKTOP_UI_SCREENSHOT_DIR || "").trim();
removeDir(userData); removeDir(chromeData);

async function login(page) {
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 10000 });
}

async function mutate(page, action, payload) {
  return page.evaluate(async ({ action, payload }) => {
    const state = await window.desktopAPI.getAppState();
    return window.desktopAPI.mutateDatabase({ action, payload, meta: { baseRevision: Number(state.__revision || 0) } });
  }, { action, payload });
}

async function openModule(page, id) {
  const aliases = {
    commissionGroupManage: { moduleId: "commissionRuleManage", step: "groups" },
    commissionApplicationManage: { moduleId: "commissionRuleManage", step: "applications" }
  };
  const expected = aliases[id] || { moduleId: id, step: "" };
  await page.evaluate((moduleId) => setActive(moduleId), id);
  await page.waitForFunction(({ moduleId, step }) => state.activeModuleId === moduleId
    && (!step || state.commissionWorkbenchStep === step)
    && Boolean(document.querySelector("#pageTitle")?.textContent), expected, { timeout: 15000 });
  await page.waitForTimeout(100);
}

async function visibleNativeSelects(page) {
  return page.evaluate(() => [...document.querySelectorAll("select")].filter((node) => {
    const style = getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return !node.classList.contains("smart-select-native-mirror")
      && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0
      && rect.width > 0 && rect.height > 0;
  }).map((node) => ({ id: node.id, key: node.dataset.key || "", text: node.outerHTML.slice(0, 180) })));
}

async function commissionModalState(page) {
  await page.waitForFunction(() => {
    const backdrop = document.querySelector("#modalBackdrop");
    if (!backdrop || backdrop.classList.contains("hidden") || backdrop.classList.contains("motion-layer-pending")) return false;
    const modal = backdrop.querySelector(".modal");
    const style = modal ? getComputedStyle(modal) : null;
    return Boolean(modal && style && Number(style.opacity || 1) >= 0.99 && (style.transform === "none" || style.transform === "matrix(1, 0, 0, 1, 0, 0)"));
  }, null, { timeout: 3000 });
  return page.evaluate(() => {
    const modal = document.querySelector("#modalBackdrop .modal");
    const save = document.querySelector("#modalSave");
    const cancel = document.querySelector("#modalCancel");
    const modalRect = modal?.getBoundingClientRect();
    const body = modal?.querySelector(".modal-body");
    const foot = modal?.querySelector(".modal-foot");
    const footRect = foot?.getBoundingClientRect();
    return {
      title: document.querySelector("#modalTitle")?.textContent?.trim() || "",
      className: modal?.className || "",
      saveText: save?.textContent?.trim() || "",
      saveHidden: Boolean(save?.hidden || save?.classList.contains("hidden")),
      saveDisabled: Boolean(save?.disabled),
      cancelText: cancel?.textContent?.trim() || "",
      modal: modalRect ? { left: modalRect.left, right: modalRect.right, top: modalRect.top, bottom: modalRect.bottom } : null,
      foot: footRect ? { left: footRect.left, right: footRect.right, top: footRect.top, bottom: footRect.bottom } : null,
      viewport: { width: innerWidth, height: innerHeight },
      bodyOverflowY: body ? getComputedStyle(body).overflowY : "",
      documentHorizontalOverflow: document.documentElement.scrollWidth - innerWidth,
      visibleNativeSelectCount: [...(modal?.querySelectorAll("select") || [])].filter((node) => {
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return !node.classList.contains("smart-select-native-mirror")
          && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0
          && rect.width > 0 && rect.height > 0;
      }).length
    };
  });
}

function assertCommissionModalGeometry(state, label) {
  assert(state.modal && state.modal.left >= -1 && state.modal.right <= state.viewport.width + 1
    && state.modal.top >= -1 && state.modal.bottom <= state.viewport.height + 1,
  `${label}必须完整位于视口内。`, state);
  assert(state.foot && state.foot.left >= -1 && state.foot.right <= state.viewport.width + 1
    && state.foot.top >= -1 && state.foot.bottom <= state.viewport.height + 1,
  `${label}底部操作区必须始终可达。`, state);
  assert(state.documentHorizontalOverflow <= 1, `${label}不得造成整页横向溢出。`, state);
  assert(state.visibleNativeSelectCount === 0, `${label}不得出现 Windows 原生下拉框。`, state);
}

(async () => {
  let primaryError = null;
  const app = await electron.launch({
    executablePath: electronPath,
    args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${chromeData}`, cwd],
    cwd,
    env: { ...process.env, BUSINESS_MANAGER_USER_DATA: userData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1" }
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await login(page);

    const consoleErrors = [];
    page.on("pageerror", (error) => consoleErrors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });

    const account = await mutate(page, "desktop-finance-account-save", {
      name: "UI 测试现金", accountType: "cash", currency: "NGN", openingDate: "2024-01-01", openingBalance: 100
    });
    assert(account.result.account.id, "UI test fixture account was not created.");

    for (const viewport of [{ width: 960, height: 720 }, { width: 1280, height: 720 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport);
      await openModule(page, "financePeriods");
      const metrics = await page.evaluate(() => {
        const pageNode = document.querySelector(".page");
        return {
          title: document.querySelector("#pageTitle")?.textContent || "",
          horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          pageScrollRange: pageNode ? pageNode.scrollHeight - pageNode.clientHeight : 0,
          visibleSelects: [...document.querySelectorAll("select")].filter((node) => {
            const style = getComputedStyle(node); const rect = node.getBoundingClientRect();
            return !node.classList.contains("smart-select-native-mirror") && style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
          }).length
        };
      });
      assert(metrics.title.includes("账期管理") && !metrics.horizontalOverflow && metrics.visibleSelects === 0,
         `账期管理在 ${viewport.width}x${viewport.height} 必须保持统一控件和无横向溢出。`, metrics);
    }

    for (const viewport of [{ width: 960, height: 720 }, { width: 1280, height: 720 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport);
      await openModule(page, "appUpdate");
      await page.locator(".update-command-surface").waitFor({ timeout: 10000 });
      const updateLayout = await page.evaluate(() => {
        const surface = document.querySelector(".update-command-surface");
        const progress = document.querySelector("[data-update-progress]");
        const pageNode = document.querySelector(".page");
        return {
          horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          pageCanScroll: Boolean(pageNode && pageNode.scrollHeight > pageNode.clientHeight),
          toneClass: [...(surface?.classList || [])].find((name) => name.startsWith("update-tone-")) || "",
          hasGlobalToneCollision: Boolean(surface?.classList.contains("success") || surface?.classList.contains("warning") || surface?.classList.contains("danger")),
          progressTag: progress?.tagName || "",
          progressInlineStyle: progress?.getAttribute("style") || ""
        };
      });
      assert(!updateLayout.horizontalOverflow && updateLayout.toneClass && !updateLayout.hasGlobalToneCollision
        && updateLayout.progressTag === "PROGRESS" && !updateLayout.progressInlineStyle,
      `升级与更新页面在 ${viewport.width}x${viewport.height} 必须无横向溢出、无全局状态类冲突且进度条符合 CSP。`, updateLayout);
    }

    await openModule(page, "financeAccounts");
    const addButton = page.getByRole("button", { name: "新增账户", exact: true });
    await addButton.click();
    await page.locator("#modalBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    const modalNativeSelects = await visibleNativeSelects(page);
    assert(modalNativeSelects.length === 0, "资金账户弹窗不得显示 Windows 原生下拉框。", modalNativeSelects);
    const bankFieldState = await page.evaluate(() => {
      const stateFor = (key) => {
        const field = document.querySelector(`#modalBody [data-field-key='${key}']`);
        return {
          hidden: Boolean(field?.hidden),
          requiredMark: Boolean(field?.querySelector(".field-required")),
          ariaRequired: field?.querySelector(".smart-select")?.__smartAnchor?.getAttribute("aria-required")
            || field?.querySelector("input")?.getAttribute("aria-required") || ""
        };
      };
      return {
        bankName: stateFor("bankName"),
        accountNumber: stateFor("accountNumber"),
        nativeDateMonthCount: [...document.querySelectorAll('#modalBody input[type="date"], #modalBody input[type="month"]')]
          .filter((node) => getComputedStyle(node).display !== "none").length,
        bankCombobox: Boolean(document.querySelector("#modalBody .smart-select[data-key='bankName'] .smart-select-input"))
      };
    });
    assert(!bankFieldState.bankName.hidden && bankFieldState.bankName.requiredMark && bankFieldState.bankName.ariaRequired === "true"
      && !bankFieldState.accountNumber.hidden && bankFieldState.accountNumber.requiredMark && bankFieldState.accountNumber.ariaRequired === "true"
      && bankFieldState.nativeDateMonthCount === 0 && bankFieldState.bankCombobox,
    "银行账户必须明确标注银行名称和完整账号必填，并使用统一智能与日期控件。", bankFieldState);
    const bankCombobox = page.locator("#modalBody .smart-select[data-key='bankName']");
    await bankCombobox.locator(".smart-select-input").fill("GTB");
    await page.waitForFunction(() => [...document.querySelectorAll(".smart-select-panel:not(.hidden) .smart-select-option")]
      .some((node) => node.textContent.includes("Guaranty Trust Bank")), null, { timeout: 10000 });
    await page.keyboard.press("Escape");

    const accountType = page.locator("#modalBody .smart-select[data-key='accountType']");
    await accountType.locator(".smart-select-trigger").click();
    const dropdownGeometry = await page.evaluate(() => {
      const panel = document.querySelector(".smart-select-panel:not(.hidden)");
      if (!panel) return null;
      const rect = panel.getBoundingClientRect();
      const options = [...panel.querySelectorAll(".smart-select-option")].map((node) => node.textContent.trim());
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, options };
    });
    const modalViewport = page.viewportSize();
    assert(dropdownGeometry && dropdownGeometry.left >= 0 && dropdownGeometry.right <= modalViewport.width
      && dropdownGeometry.top >= 0 && dropdownGeometry.bottom <= modalViewport.height
      && dropdownGeometry.options.length === 2,
    "智能下拉在弹窗中必须完整落在视口内并显示选项。", dropdownGeometry);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const selectedAccountType = await accountType.evaluate((node) => node.value);
    assert(selectedAccountType === "cash", "智能下拉方向键和 Enter 应选择下一个账户类型。", selectedAccountType);
    const cashFieldState = await page.evaluate(() => ["bankName", "accountNumber"].map((key) => {
      const field = document.querySelector(`#modalBody [data-field-key='${key}']`);
      return { key, hidden: Boolean(field?.hidden), requiredMark: Boolean(field?.querySelector(".field-required")) };
    }));
    assert(cashFieldState.every((item) => item.hidden && !item.requiredMark),
      "现金账户必须隐藏并取消银行名称和完整账号必填状态。", cashFieldState);
    await accountType.locator(".smart-select-trigger").click();
    await page.keyboard.press("Escape");
    assert(await page.locator("#modalBackdrop:not(.hidden)").isVisible(), "关闭下拉框时不能误关闭其所在业务弹窗。");
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    for (const moduleId of ["financeLedger", "financeCategories", "financeReconcile", "financeTransfer", "financePeriods", "financeReport"]) {
      await openModule(page, moduleId);
      const financeControlState = await page.evaluate((id) => ({
        moduleId: id,
        statCards: document.querySelectorAll("#stats > .stat").length,
        visibleNativeControls: [...document.querySelectorAll('select, input[type="date"], input[type="month"]')].filter((node) => {
          const style = getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          return !node.classList.contains("smart-select-native-mirror") && style.display !== "none"
            && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        }).map((node) => node.outerHTML.slice(0, 160)),
        hasDateRange: Boolean(document.querySelector(".finance-date-range, .finance-report-date-range")),
        hasMonthPicker: Boolean(document.querySelector(".finance-period-selector .month-picker"))
      }), moduleId);
      assert(financeControlState.visibleNativeControls.length === 0,
        `${moduleId} 不得显示原生下拉、日期或月份控件。`, financeControlState);
      if (["financeLedger", "financeCategories", "financeReconcile"].includes(moduleId)) {
        assert(financeControlState.statCards === 0,
          `${moduleId} 不得显示误套用的记录数、订单金额和欠款金额统计卡。`, financeControlState);
      }
      if (["financeLedger", "financeReconcile", "financeReport"].includes(moduleId)) {
        assert(financeControlState.hasDateRange, `${moduleId} 必须使用系统日期范围选择器。`, financeControlState);
      }
      if (moduleId === "financePeriods") assert(financeControlState.hasMonthPicker,
        "账期管理必须使用系统月份选择器。", financeControlState);
    }

    await openModule(page, "financeLedger");
    await page.getByRole("button", { name: "登记收入", exact: true }).click();
    await page.locator("#modalBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    const transactionFormState = await page.evaluate(() => ({
      labels: [...document.querySelectorAll("#modalBody .field-label")].map((node) => node.textContent.trim()),
      nativeDateMonthCount: [...document.querySelectorAll('#modalBody input[type="date"], #modalBody input[type="month"]')]
        .filter((node) => getComputedStyle(node).display !== "none").length,
      counterpartyCombobox: Boolean(document.querySelector("#modalBody .smart-select[data-key='counterparty'] .smart-select-input")),
      noteRequired: Boolean(document.querySelector("#modalBody [data-field-key='note'] .field-required"))
    }));
    assert(transactionFormState.labels.includes("对方") && transactionFormState.labels.includes("用途/备注")
      && !transactionFormState.labels.includes("用途") && !transactionFormState.labels.includes("备注")
      && transactionFormState.nativeDateMonthCount === 0 && transactionFormState.counterpartyCombobox && !transactionFormState.noteRequired,
    "收支登记必须合并用途/备注、允许留空，并使用客户联想和系统日期控件。", transactionFormState);
    const customerProbe = await page.evaluate(async () => {
      const result = await window.desktopAPI.queryDatabaseList({ module: "customerManage", page: 1, pageSize: 1 });
      return String(result?.rows?.[0]?.name || "").slice(0, 1);
    });
    assert(customerProbe, "客户联想测试需要至少一个客户。", customerProbe);
    const counterparty = page.locator("#modalBody .smart-select[data-key='counterparty']");
    await counterparty.locator(".smart-select-input").fill(customerProbe || "a");
    await page.waitForFunction(() => document.querySelectorAll(".smart-select-panel:not(.hidden) .smart-select-option").length > 0, null, { timeout: 10000 });
    await counterparty.locator(".smart-select-input").fill("自定义合作方");
    await page.keyboard.press("Escape");
    const customCounterpartyValue = await counterparty.evaluate((node) => node.value);
    assert(customCounterpartyValue === "自定义合作方", "对方智能输入必须允许保存自定义文本。", customCounterpartyValue);
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    for (const viewport of [{ width: 1280, height: 720 }, { width: 960, height: 492 }, { width: 683, height: 336 }]) {
      await page.setViewportSize(viewport);
      for (const actionLabel of ["登记收入", "登记支出"]) {
        await openModule(page, "financeLedger");
        await page.getByRole("button", { name: actionLabel, exact: true }).click();
        await page.locator("#modalBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
        const datetimeGeometry = await page.evaluate(() => {
          const modal = document.querySelector("#modalBackdrop .modal");
          const body = modal?.querySelector(".modal-body");
          const foot = modal?.querySelector(".modal-foot");
          const datetime = modal?.querySelector(".finance-datetime-control");
          const parts = [...(datetime?.children || [])].map((node) => {
            const rect = node.getBoundingClientRect();
            return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
          });
          const categoryField = modal?.querySelector("[data-field-key='categoryId']");
          const datetimeField = modal?.querySelector("[data-field-key='occurredAt']");
          const categoryControl = categoryField?.querySelector(".smart-select-trigger");
          const dateControl = datetimeField?.querySelector(".date-picker-trigger");
          const modalRect = modal?.getBoundingClientRect();
          const footRect = foot?.getBoundingClientRect();
          const categoryRect = categoryField?.getBoundingClientRect();
          const datetimeFieldRect = datetimeField?.getBoundingClientRect();
          const categoryControlRect = categoryControl?.getBoundingClientRect();
          const dateControlRect = dateControl?.getBoundingClientRect();
          return {
            modalClass: modal?.className || "",
            modal: modalRect ? { left: modalRect.left, right: modalRect.right, top: modalRect.top, bottom: modalRect.bottom } : null,
            foot: footRect ? { top: footRect.top, bottom: footRect.bottom } : null,
            viewport: { width: innerWidth, height: innerHeight },
            documentOverflow: document.documentElement.scrollWidth - innerWidth,
            bodyOverflow: body ? body.scrollWidth - body.clientWidth : 999,
            datetimeOverflow: datetime ? datetime.scrollWidth - datetime.clientWidth : 999,
            parts,
            categoryField: categoryRect ? { left: categoryRect.left, right: categoryRect.right, top: categoryRect.top, bottom: categoryRect.bottom } : null,
            datetimeField: datetimeFieldRect ? { left: datetimeFieldRect.left, right: datetimeFieldRect.right, top: datetimeFieldRect.top, bottom: datetimeFieldRect.bottom } : null,
            controlTopDelta: categoryControlRect && dateControlRect ? Math.abs(categoryControlRect.top - dateControlRect.top) : 999,
            saveVisible: Boolean(document.querySelector("#modalSave")?.getBoundingClientRect().height),
            visibleNativeControls: [...(modal?.querySelectorAll('select, input[type="date"], input[type="time"], input[type="datetime-local"]') || [])]
              .filter((node) => {
                const style = getComputedStyle(node); const rect = node.getBoundingClientRect();
                return !node.classList.contains("smart-select-native-mirror") && style.display !== "none"
                  && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
              }).length
          };
        });
        assert(datetimeGeometry.modalClass.includes("finance-datetime-modal")
          && datetimeGeometry.modal && datetimeGeometry.modal.left >= -1
          && datetimeGeometry.modal.right <= datetimeGeometry.viewport.width + 1
          && datetimeGeometry.modal.top >= -1 && datetimeGeometry.modal.bottom <= datetimeGeometry.viewport.height + 1
          && datetimeGeometry.foot && datetimeGeometry.foot.bottom <= datetimeGeometry.viewport.height + 1
          && datetimeGeometry.documentOverflow <= 1 && datetimeGeometry.bodyOverflow <= 1
          && datetimeGeometry.datetimeOverflow <= 1 && datetimeGeometry.parts.length === 3
          && datetimeGeometry.parts.every((part) => part.width >= 83 && part.left >= datetimeGeometry.modal.left - 1 && part.right <= datetimeGeometry.modal.right + 1)
          && datetimeGeometry.saveVisible && datetimeGeometry.visibleNativeControls === 0,
        `${actionLabel}弹窗在 ${viewport.width}x${viewport.height} 必须完整显示日期、小时和分钟且无横向滚动。`, datetimeGeometry);
        if (viewport.width > 860) {
          assert(datetimeGeometry.controlTopDelta <= 2,
            `${actionLabel}弹窗的资金类型与发生时间控件必须在同一基线。`, datetimeGeometry);
        } else {
          assert(datetimeGeometry.categoryField && datetimeGeometry.datetimeField
            && Math.abs(datetimeGeometry.categoryField.left - datetimeGeometry.datetimeField.left) <= 2
            && datetimeGeometry.datetimeField.top >= datetimeGeometry.categoryField.bottom - 1,
          `${actionLabel}弹窗在窄屏必须切换为单列。`, datetimeGeometry);
        }
        const minuteControl = page.locator("#modalBody .finance-datetime-control .finance-datetime-part").nth(1);
        await minuteControl.locator(".smart-select-trigger").click();
        const minutePanel = await page.evaluate(() => {
          const root = document.querySelector("#modalBody .finance-datetime-control .finance-datetime-part:nth-child(3) .smart-select");
          const trigger = root?.querySelector(".smart-select-trigger")?.getBoundingClientRect();
          const panel = document.querySelector(".smart-select-panel:not(.hidden)");
          panel?.getAnimations?.().forEach((animation) => animation.finish());
          const rect = panel?.getBoundingClientRect();
          return trigger && rect ? {
            triggerWidth: trigger.width,
            panelWidth: rect.width,
            left: rect.left,
            right: rect.right,
            sizing: panel.dataset.panelSizing || "",
            viewportWidth: innerWidth
          } : null;
        });
        assert(minutePanel && minutePanel.sizing === "fit-trigger"
          && Math.abs(minutePanel.panelWidth - minutePanel.triggerWidth) <= 2
          && minutePanel.left >= 0 && minutePanel.right <= minutePanel.viewportWidth,
        "分钟下拉面板必须与触发框等宽且不越过视口。", minutePanel);
        await page.keyboard.press("Escape");
        await page.locator("#modalCancel").click();
        await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
      }
    }

    await page.setViewportSize({ width: 1280, height: 720 });
    const smartPanelSizingProbe = await page.evaluate(() => {
      const measure = (options) => {
        const control = createSmartSelect({ options, value: options[0].value, panelSizing: "fit-trigger" });
        control.style.position = "fixed";
        control.style.left = "20px";
        control.style.top = "20px";
        control.style.width = "104px";
        document.body.appendChild(control);
        control.__smartOpen();
        control.__smartPanel?.getAnimations?.().forEach((animation) => animation.finish());
        const trigger = control.__smartAnchor.getBoundingClientRect();
        const panel = control.__smartPanel.getBoundingClientRect();
        const result = { triggerWidth: trigger.width, panelWidth: panel.width, panelRight: panel.right, viewportWidth: innerWidth };
        control.__disposeSmartControl();
        control.remove();
        return result;
      };
      return {
        short: measure([{ value: "a", label: "短项" }, { value: "b", label: "另一项" }]),
        long: measure([{ value: "a", label: "短项" }, { value: "b", label: "这是一个确实需要自动加宽才能完整识别的普通下拉选项" }])
      };
    });
    assert(Math.abs(smartPanelSizingProbe.short.panelWidth - smartPanelSizingProbe.short.triggerWidth) <= 2
      && smartPanelSizingProbe.long.panelWidth > smartPanelSizingProbe.long.triggerWidth
      && smartPanelSizingProbe.long.panelRight <= smartPanelSizingProbe.long.viewportWidth,
    "普通智能下拉应在短选项时贴合触发框，长选项时仅按需加宽且不得越界。", smartPanelSizingProbe);

    for (const viewport of [{ width: 960, height: 492 }, { width: 683, height: 336 }]) {
      await page.setViewportSize(viewport);
      await openModule(page, "financeAccounts");
      await page.getByRole("button", { name: "新增账户", exact: true }).click();
      await page.locator("#modalBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
      const compactFinanceModal = await page.evaluate(() => {
        const modal = document.querySelector("#modalBackdrop .modal");
        const foot = modal?.querySelector(".modal-foot");
        const modalRect = modal?.getBoundingClientRect();
        const footRect = foot?.getBoundingClientRect();
        return {
          modal: modalRect ? { left: modalRect.left, right: modalRect.right, top: modalRect.top, bottom: modalRect.bottom } : null,
          foot: footRect ? { left: footRect.left, right: footRect.right, top: footRect.top, bottom: footRect.bottom } : null,
          viewport: { width: innerWidth, height: innerHeight },
          documentOverflow: document.documentElement.scrollWidth - innerWidth,
          saveVisible: Boolean(document.querySelector("#modalSave")?.getBoundingClientRect().height),
          visibleNativeControls: [...modal.querySelectorAll('select, input[type="date"], input[type="month"]')].filter((node) => {
            const style = getComputedStyle(node); const rect = node.getBoundingClientRect();
            return !node.classList.contains("smart-select-native-mirror") && style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
          }).length
        };
      });
      assert(compactFinanceModal.modal && compactFinanceModal.modal.left >= -1
        && compactFinanceModal.modal.right <= compactFinanceModal.viewport.width + 1
        && compactFinanceModal.modal.top >= -1 && compactFinanceModal.modal.bottom <= compactFinanceModal.viewport.height + 1
        && compactFinanceModal.foot && compactFinanceModal.foot.bottom <= compactFinanceModal.viewport.height + 1
        && compactFinanceModal.documentOverflow <= 1 && compactFinanceModal.saveVisible
        && compactFinanceModal.visibleNativeControls === 0,
      `资金账户弹窗在 ${viewport.width}x${viewport.height} 必须位于视口内且保存按钮可达。`, compactFinanceModal);
      if (screenshotDir) {
        await page.waitForFunction(() => {
          const backdrop = document.querySelector("#modalBackdrop");
          const modal = backdrop?.querySelector(".modal");
          return Boolean(backdrop && modal
            && !backdrop.classList.contains("motion-layer-pending")
            && (backdrop.getAnimations?.().length || 0) === 0
            && (modal.getAnimations?.().length || 0) === 0);
        }, null, { timeout: 3000 });
        await page.screenshot({ path: path.join(screenshotDir, `finance-account-modal-${viewport.width}x${viewport.height}.png`) });
      }
      await page.locator("#modalCancel").click();
      await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    }
    await page.setViewportSize({ width: 1280, height: 720 });

    await openModule(page, "commissionRuleManage");
    await page.getByRole("button", { name: "新建规则", exact: true }).click();
    await page.locator(".modal.commission-rule-editor-modal").waitFor({ state: "visible", timeout: 10000 });
    const commissionNativeSelects = await visibleNativeSelects(page);
    assert(commissionNativeSelects.length === 0, "客户佣金规则编辑器不得显示 Windows 原生下拉框。", commissionNativeSelects);
    const editorHelpState = await page.evaluate(() => ({
      visibleHelpCount: [...document.querySelectorAll(".commission-rule-editor .commission-field-help")]
        .filter((node) => getComputedStyle(node).display !== "none" && node.textContent.trim()).length,
      describedControls: [...document.querySelectorAll(".commission-rule-editor [aria-describedby]")].length,
      fullHelpOpen: Boolean(document.querySelector(".commission-rule-help-details")?.open),
      fullHelpText: document.querySelector(".commission-rule-help-details")?.textContent || "",
      tierGuidance: document.querySelector("[data-tier-guidance]")?.textContent || ""
    }));
    assert(editorHelpState.visibleHelpCount >= 10 && editorHelpState.describedControls >= 10,
      "佣金规则关键字段必须显示说明并通过 aria-describedby 关联控件。", editorHelpState);
    assert(!editorHelpState.fullHelpOpen && editorHelpState.fullHelpText.includes("整档计算")
      && editorHelpState.fullHelpText.includes("当单抵扣"),
    "完整规则说明必须默认折叠并覆盖算法、基数、阶梯和兑现方式。", editorHelpState);
    assert(editorHelpState.tierGuidance.includes("起始金额包含")
      && editorHelpState.tierGuidance.includes("0 → 1,000,100"),
    "阶梯区域必须直接说明边界语义和 NGN 100 万示例。", editorHelpState);
    await page.locator(".commission-rule-help-details > summary").click();
    assert(await page.locator(".commission-rule-help-details").evaluate((node) => node.open),
      "完整规则说明必须可以展开和收起。");
    await page.locator(".commission-rule-help-details > summary").click();
    await page.locator("[data-key='commissionRuleName']").fill("UI 动态边界试算规则");

    const commissionType = page.locator(".commission-rule-editor-modal .smart-select[data-key='commissionType']");
    await commissionType.locator(".smart-select-trigger").click();
    const commissionDropdownGeometry = await page.evaluate(() => {
      const panel = document.querySelector(".smart-select-panel:not(.hidden)");
      if (!panel) return null;
      const rect = panel.getBoundingClientRect();
      return {
        left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
        options: [...panel.querySelectorAll(".smart-select-option")].map((node) => node.textContent.trim()),
        descriptions: [...panel.querySelectorAll(".smart-select-option")].map((node) => node.dataset.description || "")
      };
    });
    const commissionDropdownViewport = page.viewportSize();
    assert(commissionDropdownGeometry && commissionDropdownGeometry.left >= 0
      && commissionDropdownGeometry.right <= commissionDropdownViewport.width
      && commissionDropdownGeometry.top >= 0
      && commissionDropdownGeometry.bottom <= commissionDropdownViewport.height
      && commissionDropdownGeometry.options.includes("单笔订单阶梯")
      && commissionDropdownGeometry.descriptions.every(Boolean),
    "佣金规则智能下拉必须完整落在视口内并显示算法选项。", commissionDropdownGeometry);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert(await commissionType.evaluate((node) => node.value) === "order_tier",
      "佣金规则智能下拉应支持方向键和 Enter 切换算法。");
    await commissionType.locator(".smart-select-trigger").click();
    await page.keyboard.press("Escape");
    assert(await page.locator("#modalBackdrop:not(.hidden)").isVisible(), "关闭佣金智能下拉时不能误关闭规则编辑器。");
    await page.getByRole("button", { name: "添加组件", exact: true }).click();
    assert(await page.locator(".commission-component-line .commission-editor-smart-select").count() === 1,
      "动态高级组件必须使用系统智能下拉。");
    const componentType = page.locator(".commission-component-line [data-component='type']");
    await componentType.evaluate((node) => {
      node.value = "bonus";
      node.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const componentDynamicState = await page.locator(".commission-component-line").evaluate((row) => ({
      valueLabel: row.querySelector("[data-component-value-label]")?.textContent || "",
      thresholdLabel: row.querySelector("[data-component-threshold-label]")?.textContent || "",
      thresholdDisabled: Boolean(row.querySelector("[data-component='threshold']")?.disabled),
      help: row.querySelector("[data-component-type-help]")?.textContent || ""
    }));
    assert(componentDynamicState.valueLabel === "奖金金额" && componentDynamicState.thresholdLabel === "达标门槛"
      && !componentDynamicState.thresholdDisabled && componentDynamicState.help.includes("达到门槛"),
    "高级组件切换类型后必须同步字段名称、禁用状态和示例说明。", componentDynamicState);
    await componentType.evaluate((node) => {
      node.value = "percentage";
      node.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const tierRows = page.locator(".commission-tier-line");
    await tierRows.first().locator("[data-tier='max']").fill("1000100");
    await tierRows.first().locator("[data-tier='label']").fill("100 万及以下");
    await page.getByRole("button", { name: "添加档位", exact: true }).click();
    await tierRows.nth(1).locator("[data-tier='min']").fill("1000100");
    await tierRows.nth(1).locator("[data-tier='rate']").fill("5");
    await tierRows.nth(1).locator("[data-tier='label']").fill("超过 100 万");
    await page.waitForFunction(() => document.querySelector("[data-preview-state]")?.textContent === "试算完成", null, { timeout: 10000 });
    const boundaryPreview = await page.evaluate(() => ({
      summary: document.querySelector("[data-preview-result]")?.textContent || "",
      boundaries: document.querySelector("[data-boundary-result]")?.textContent || "",
      saveDisabled: document.querySelector("#modalSave")?.disabled
    }));
    assert(boundaryPreview.summary.includes("₦ 30,000") && boundaryPreview.summary.includes("100 万及以下")
      && boundaryPreview.boundaries.includes("₦ 1,000,100") && boundaryPreview.boundaries.includes("超过 100 万")
      && boundaryPreview.boundaries.includes("₦ 50,000") && !boundaryPreview.saveDisabled,
    "当前草稿必须实时展示 100 万 3%、1,000,100 起 5% 的正式边界试算。", boundaryPreview);

    await tierRows.first().locator("[data-tier='max']").fill("1000001");
    await tierRows.nth(1).locator("[data-tier='min']").fill("1000001");
    await page.waitForTimeout(350);
    const invalidStepState = await page.evaluate(() => ({
      saveDisabled: document.querySelector("#modalSave")?.disabled,
      invalidCount: document.querySelectorAll(".commission-tier-line [aria-invalid='true']").length,
      errors: [...document.querySelectorAll(".commission-tier-line .commission-field-error")].map((node) => node.textContent)
    }));
    assert(invalidStepState.saveDisabled && invalidStepState.invalidCount >= 2
      && invalidStepState.errors.some((message) => message.includes("100") && message.includes("整数倍")),
    "NGN 非 100 整数步长必须标红并禁用保存。", invalidStepState);
    await tierRows.first().locator("[data-tier='max']").fill("1000100");
    await tierRows.nth(1).locator("[data-tier='min']").fill("1000200");
    await page.waitForTimeout(350);
    const gapState = await page.evaluate(() => ({
      saveDisabled: document.querySelector("#modalSave")?.disabled,
      errors: [...document.querySelectorAll(".commission-tier-line .commission-field-error")].map((node) => node.textContent)
    }));
    assert(gapState.saveDisabled && gapState.errors.some((message) => message.includes("不能留空、重叠或断开")),
      "档位断层或重叠必须显示具体修正方法并禁用保存。", gapState);
    await tierRows.nth(1).locator("[data-tier='min']").fill("1000100");
    const fulfillment = page.locator(".commission-rule-editor-modal .smart-select[data-key='commissionFulfillment']");
    await fulfillment.evaluate((node) => {
      node.value = "instant_deduction";
      node.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.locator("[data-preview='remainingReceivable']").fill("10000");
    await page.waitForFunction(() => document.querySelector("[data-preview-state]")?.textContent === "试算完成", null, { timeout: 10000 });
    const fulfillmentPreview = await page.locator("[data-preview-result]").textContent();
    assert(fulfillmentPreview.includes("当单抵扣₦ 10,000") && fulfillmentPreview.includes("账户充值₦ 20,000"),
      "当单抵扣超过示例剩余应收时，试算必须显示超出部分进入佣金账户。", fulfillmentPreview);

    const commissionViewports = [
      { label: "1920x1032", width: 1920, height: 1032 },
      { label: "1280x672", width: 1280, height: 672 },
      { label: "960x492", width: 960, height: 492 },
      { label: "683x336", width: 683, height: 336 },
      { label: "3440x1392", width: 3440, height: 1392 }
    ];
    for (const viewport of commissionViewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.waitForTimeout(80);
      const layout = await page.evaluate(() => {
        const modal = document.querySelector(".modal.commission-rule-editor-modal");
        const body = modal?.querySelector(".modal-body");
        const editor = modal?.querySelector(".commission-rule-editor");
        const foot = modal?.querySelector(".modal-foot");
        const pickerGrid = modal?.querySelector(".commission-scope-picker-grid");
        const pickers = [...(pickerGrid?.querySelectorAll(":scope > .commission-scope-picker") || [])];
        const card = pickers[0];
        const srOnly = card?.querySelector(".sr-only");
        const compactLabel = modal?.querySelector(".commission-tier-line .commission-editor-cell > span");
        const lineHead = modal?.querySelector(".commission-tier-head");
        const checkRows = [...(modal?.querySelectorAll(".commission-editor-check") || [])].map((row) => {
          const inputRect = row.querySelector('input[type="checkbox"]')?.getBoundingClientRect();
          const textNode = row.querySelector(":scope > span");
          const textRect = textNode?.getBoundingClientRect();
          return {
            inputWidth: inputRect?.width || 0,
            inputHeight: inputRect?.height || 0,
            textWidth: textRect?.width || 0,
            overflow: row.scrollWidth - row.clientWidth,
            writingMode: textNode ? getComputedStyle(textNode).writingMode : ""
          };
        });
        const mixedRate = modal?.querySelector("[data-mixed-rate]");
        const visibility = modal?.querySelector(".commission-editor-visibility");
        const visibilityControls = [
          visibility?.querySelector("[data-editor-field='timeZone'] .smart-select-input"),
          ...(visibility?.querySelectorAll(".commission-editor-check") || [])
        ].filter(Boolean);
        const visibilityHelp = [...(visibility?.querySelectorAll(".commission-field-help") || [])];
        const visibilityTitles = [
          visibility?.querySelector("[data-editor-field='timeZone'] > span"),
          ...(visibility?.querySelectorAll(".commission-editor-choice-title") || [])
        ].filter(Boolean);
        const modalRect = modal?.getBoundingClientRect();
        const bodyRect = body?.getBoundingClientRect();
        const editorRect = editor?.getBoundingClientRect();
        const footRect = foot?.getBoundingClientRect();
        const srRect = srOnly?.getBoundingClientRect();
        const pickerColumns = new Set(pickers.map((node) => Math.round(node.getBoundingClientRect().left))).size;
        return {
          viewport: { width: innerWidth, height: innerHeight },
          documentHorizontalOverflow: document.documentElement.scrollWidth - innerWidth,
          modal: modalRect ? { left: modalRect.left, right: modalRect.right, top: modalRect.top, bottom: modalRect.bottom } : null,
          bodyDisplay: body ? getComputedStyle(body).display : "",
          bodyOverflowX: body ? getComputedStyle(body).overflowX : "",
          bodyClientHeight: body?.clientHeight || 0,
          bodyScrollHeight: body?.scrollHeight || 0,
          bodyHorizontalOverflow: body ? body.scrollWidth - body.clientWidth : 0,
          visualRightOverflow: body ? Math.max(0, ...[...body.querySelectorAll("*")].map((node) => {
            const style = getComputedStyle(node);
            if (style.display === "none" || style.visibility === "hidden") return 0;
            return node.getBoundingClientRect().right - body.getBoundingClientRect().right;
          })) : 0,
          horizontalOffenders: body ? [...body.querySelectorAll("*")].map((node) => ({
            tag: node.tagName,
            className: node.className || "",
            overflow: node.scrollWidth - node.clientWidth,
            right: node.getBoundingClientRect().right - body.getBoundingClientRect().right
          })).filter((item) => item.overflow > 1 || item.right > 1).sort((left, right) => Math.max(right.overflow, right.right) - Math.max(left.overflow, left.right)).slice(0, 6) : [],
          editorWidthRatio: bodyRect && editorRect ? editorRect.width / bodyRect.width : 0,
          foot: footRect ? { left: footRect.left, right: footRect.right, top: footRect.top, bottom: footRect.bottom } : null,
          pickerColumns,
          pickerCount: pickers.length,
          pickerOverflow: card ? card.scrollWidth - card.clientWidth : 0,
          srOnly: srRect ? { width: srRect.width, height: srRect.height, position: getComputedStyle(srOnly).position } : null,
          compactLabelVisible: compactLabel ? getComputedStyle(compactLabel).display !== "none" : false,
          lineHeadVisible: lineHead ? getComputedStyle(lineHead).display !== "none" : false,
          checkRows,
          visibilityControlTops: visibilityControls.map((node) => node.getBoundingClientRect().top),
          visibilityHelpTops: visibilityHelp.map((node) => node.getBoundingClientRect().top),
          visibilityTitleTops: visibilityTitles.map((node) => node.getBoundingClientRect().top),
          mixedRateVisible: mixedRate ? getComputedStyle(mixedRate).display !== "none" : false,
          visibleNativeSelectCount: [...(modal?.querySelectorAll("select") || [])].filter((node) => {
            const style = getComputedStyle(node); const rect = node.getBoundingClientRect();
            return !node.classList.contains("smart-select-native-mirror") && style.display !== "none"
              && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
          }).length
        };
      });
      assert(layout.modal && layout.modal.left >= -1 && layout.modal.right <= layout.viewport.width + 1
        && layout.modal.top >= -1 && layout.modal.bottom <= layout.viewport.height + 1,
      `${viewport.label} 佣金规则编辑器必须完整位于视口内。`, layout);
      assert(layout.documentHorizontalOverflow <= 1 && layout.visualRightOverflow <= 1
        && layout.bodyDisplay === "block" && layout.bodyOverflowX === "hidden" && layout.editorWidthRatio >= 0.9,
        `${viewport.label} 佣金规则内容必须占满弹窗主体且无整页横向溢出。`, layout);
      assert(layout.foot && layout.foot.left >= -1 && layout.foot.right <= layout.viewport.width + 1
        && layout.foot.top >= -1 && layout.foot.bottom <= layout.viewport.height + 1,
      `${viewport.label} 佣金规则底部操作区必须保持可见。`, layout);
      assert(layout.pickerCount === 4 && layout.pickerColumns >= 1 && layout.pickerColumns <= 2 && layout.pickerOverflow <= 1,
        `${viewport.label} 商品与类别范围必须使用无溢出的单列或双列布局。`, layout);
      assert(layout.srOnly && layout.srOnly.width <= 1 && layout.srOnly.height <= 1 && layout.srOnly.position === "absolute",
        `${viewport.label} 搜索辅助标签必须只对读屏器可见。`, layout);
      assert(layout.visibleNativeSelectCount === 0, `${viewport.label} 佣金规则编辑器不得出现原生下拉框。`, layout);
      assert(layout.checkRows.length === 2 && layout.checkRows.every((row) => row.inputWidth <= 20 && row.inputHeight <= 20
        && row.textWidth >= 120 && row.overflow <= 1 && row.writingMode === "horizontal-tb"),
      `${viewport.label} 客户可见性复选项必须保持紧凑横向排版。`, layout);
      if (viewport.width > 720) {
        const aligned = (values) => values.length === 3 && Math.max(...values) - Math.min(...values) <= 1;
        assert(aligned(layout.visibilityTitleTops) && aligned(layout.visibilityControlTops) && aligned(layout.visibilityHelpTops),
          `${viewport.label} 公司业务时区与客户可见性字段的标题、控件和说明必须分别平行对齐。`, layout);
      }
      assert(!layout.mixedRateVisible, `${viewport.label} 非混合兑现方式不得显示混合抵扣比例。`, layout);
      if (viewport.width <= 980) {
        assert(layout.compactLabelVisible && !layout.lineHeadVisible,
          `${viewport.label} 紧凑阶梯行必须显示逐字段标签并隐藏宽屏表头。`, layout);
      } else {
        assert(!layout.compactLabelVisible && layout.lineHeadVisible,
          `${viewport.label} 宽屏阶梯行必须保留表格式表头。`, layout);
      }
      if (viewport.width <= 720) assert(layout.pickerColumns === 1, `${viewport.label} 极窄窗口范围选择器必须单列显示。`, layout);
      if (viewport.height <= 492) assert(layout.bodyScrollHeight > layout.bodyClientHeight,
        `${viewport.label} 低高度窗口必须由弹窗内容区独立滚动。`, layout);
      if (screenshotDir) {
        fs.mkdirSync(screenshotDir, { recursive: true });
        const modalBody = page.locator(".commission-rule-editor-modal .modal-body");
        await modalBody.evaluate((node) => { node.scrollTop = 0; });
        await page.screenshot({ path: path.join(screenshotDir, `commission-rule-editor-${viewport.label}-top.png`) });
        await modalBody.evaluate((node) => { node.scrollTop = node.scrollHeight; });
        await page.screenshot({ path: path.join(screenshotDir, `commission-rule-editor-${viewport.label}-scope.png`) });
        await modalBody.evaluate((node) => { node.scrollTop = 0; });
      }
    }

    await page.setViewportSize({ width: 960, height: 492 });
    const firstScopeCard = page.locator(".commission-scope-picker").first();
    const scopeCountBeforeCancel = await firstScopeCard.locator("[data-scope-summary-state]").innerText();
    await firstScopeCard.getByRole("button", { name: "管理范围", exact: true }).click();
    const scopeManager = page.locator(".commission-scope-manager");
    await scopeManager.waitFor({ state: "visible", timeout: 10000 });
    const scopeManagerGeometry = await scopeManager.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return {
        left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
        horizontalOverflow: node.scrollWidth - node.clientWidth,
        tabs: [...node.querySelectorAll(".commission-scope-tabs button")].map((button) => button.textContent.trim())
      };
    });
    assert(scopeManagerGeometry.left >= 0 && scopeManagerGeometry.right <= 960
      && scopeManagerGeometry.top >= 0 && scopeManagerGeometry.bottom <= 492
      && scopeManagerGeometry.horizontalOverflow <= 1 && scopeManagerGeometry.tabs.length === 4,
    "商品范围管理大弹窗必须位于视口内并提供四个范围标签页。", scopeManagerGeometry);
    const scopeManagerRows = scopeManager.locator(".commission-scope-result-row");
    await scopeManagerRows.first().waitFor({ state: "visible", timeout: 10000 });
    await scopeManagerRows.first().locator("input[type='checkbox']").check();
    await scopeManager.getByRole("button", { name: "取消", exact: true }).click();
    await scopeManager.waitFor({ state: "detached", timeout: 10000 });
    assert(await firstScopeCard.locator("[data-scope-summary-state]").innerText() === scopeCountBeforeCancel,
      "取消范围管理不得写回规则草稿。", { before: scopeCountBeforeCancel, after: await firstScopeCard.innerText() });
    await firstScopeCard.getByRole("button", { name: "管理范围", exact: true }).click();
    await scopeManager.waitFor({ state: "visible", timeout: 10000 });
    const firstScopeRow = scopeManager.locator(".commission-scope-result-row").first();
    await firstScopeRow.waitFor({ state: "visible", timeout: 10000 });
    await firstScopeRow.locator("input[type='checkbox']").check();
    await scopeManager.getByRole("button", { name: "应用选择", exact: true }).click();
    await page.locator("#appDialogBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    await page.waitForFunction(() => !document.querySelector("#appDialogBackdrop")?.classList.contains("motion-layer-pending"), null, { timeout: 10000 });
    const applyConfirmText = (await page.locator("#appDialogMessage").textContent()) || "";
    assert(applyConfirmText.includes("应用到规则草稿") && applyConfirmText.includes("保存草稿"),
      "应用范围选择必须说明写回草稿与保存草稿的区别。", applyConfirmText);
    await page.locator("#appDialogCancel").click();
    await page.locator("#appDialogBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    assert(await scopeManager.isVisible() && await firstScopeRow.locator("input[type='checkbox']").isChecked(),
      "取消应用确认后必须保留范围弹窗与当前选择。", await scopeManager.innerText());
    await scopeManager.getByRole("button", { name: "应用选择", exact: true }).click();
    await page.locator("#appDialogBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    await page.locator("#appDialogOk").click();
    await scopeManager.waitFor({ state: "detached", timeout: 10000 });
    assert(/已选择\s+1\s+项/.test(await firstScopeCard.locator("[data-scope-summary-state]").innerText()),
      "应用范围选择必须更新规则摘要卡。", await firstScopeCard.innerText());
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    const commissionFixture = await page.evaluate(async () => {
      const freshState = await window.desktopAPI.getAppState();
      state.data.__revision = Number(freshState.__revision || 0);
      const draft = await mutateDesktopCommissionAction("desktop-commission-rule-save", {
        code: `ui-commission-${Date.now()}`,
        name: "UI 弹窗顺序测试规则",
        description: "验证只读弹窗不会污染后续业务弹窗",
        type: "order_tier",
        basis: "actual_payment",
        tierAlgorithm: "volume",
        fulfillmentType: "monthly",
        currencyCode: "NGN",
        businessTimeZone: "Africa/Lagos",
        customerVisible: true,
        progressVisible: false,
        tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 5, bonusAmount: 0, label: "基础档" }],
        components: [],
        goodsScope: { includeGoodsIds: [], excludeGoodsIds: [], includeCategoryIds: [], excludeCategoryIds: [] }
      });
      const group = await mutateDesktopCommissionAction("desktop-commission-group-save", {
        name: `UI 分组 ${Date.now()}`,
        status: "active",
        description: "弹窗布局测试"
      });
      const customers = await window.desktopAPI.queryDatabaseList({ module: 'customerManage', page: 1, pageSize: 1 });
      const customer = customers.rows[0];
      if (!customer?.id) throw new Error('佣金 UI 测试必须包含持久化客户，不能跳过台账核对。');
      return {
        draft,
        groupId: Number(group.groupId || group.id || 0),
        customerId: Number(customer?.id || 0),
        customerName: customer?.name || ""
      };
    });

    await page.setViewportSize({ width: 960, height: 492 });
    await page.evaluate(async (ruleId) => {
      const result = await commissionQuery("commissionRules", {}, { page: 1, pageSize: 100 });
      const rule = (result.rows || []).find((row) => Number(row.id) === Number(ruleId));
      if (!rule) throw new Error("佣金 UI 测试规则不存在");
      await openCommissionRuleHistory(rule);
    }, commissionFixture.draft.ruleId);
    await page.locator(".modal.commission-history-modal").waitFor({ state: "visible", timeout: 10000 });
    let modalState = await commissionModalState(page);
    assertCommissionModalGeometry(modalState, "版本历史弹窗");
    assert(modalState.saveHidden && modalState.cancelText === "关闭", "版本历史必须是只读弹窗。", modalState);
    assert(await page.locator(".commission-version-card").count() >= 1
      && await page.locator(".commission-config-details:not([open])").count() >= 1,
    "版本历史必须完整利用内容区并默认折叠完整配置。", modalState);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "commission-modal-version-history-960x492.png") });
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    const simulationLedgerCountBefore = await page.evaluate(async (customerId) => {
      const result = await commissionQuery("commissionLedger", { customerId }, { page: 1, pageSize: 1 });
      return Number(result.total || 0);
    }, commissionFixture.customerId);
    await page.evaluate(async (versionId) => {
      const result = await commissionQuery("commissionRuleVersions", {}, { page: 1, pageSize: 100 });
      const version = (result.rows || []).find((row) => Number(row.id) === Number(versionId));
      if (!version) throw new Error("佣金 UI 测试规则版本不存在");
      await simulateCommissionRuleVersion(version);
    }, commissionFixture.draft.versionId);
    await page.locator(".modal.commission-simulation-modal").waitFor({ state: "visible", timeout: 10000 });
    modalState = await commissionModalState(page);
    assertCommissionModalGeometry(modalState, "佣金模拟弹窗");
    assert(!modalState.saveHidden && !modalState.saveDisabled && modalState.saveText === "运行模拟",
      "模拟弹窗必须恢复可操作的运行模拟按钮。", modalState);
    await page.locator("[data-key='baseAmount']").fill("10000");
    await page.locator("[data-key='quantity']").fill("1");
    await page.locator("#modalSave").click();
    await page.waitForFunction(() => Boolean(document.querySelector(".commission-simulation-summary")), null, { timeout: 10000 });
    const simulation = await page.evaluate(async ({ versionId, customerId, before }) => {
      const uiText = document.querySelector(".commission-simulation-summary")?.textContent || "";
      const expected = await window.desktopAPI.queryDatabaseList({
        module: "commissionRuleSimulation",
        versionId,
        baseAmount: 10000,
        quantity: 1
      });
      const afterResult = await commissionQuery("commissionLedger", { customerId }, { page: 1, pageSize: 1 });
      return {
        uiText,
        expectedAmount: Number(expected?.calculation?.amount || 0),
        ledgerCountBefore: before,
        ledgerCountAfter: Number(afterResult.total || 0)
      };
    }, { versionId: commissionFixture.draft.versionId, customerId: commissionFixture.customerId, before: simulationLedgerCountBefore });
    assert(/500/.test(simulation.uiText) && simulation.expectedAmount === 500,
      "模拟弹窗结果必须与主进程算法一致。", simulation);
    assert(simulation.ledgerCountAfter === simulation.ledgerCountBefore,
      "运行模拟不得新增佣金账本记录。", simulation);
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "commission-modal-simulation-960x492.png") });
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    const operationDialogs = [
      {
        label: "新建分组弹窗",
        open: () => page.evaluate(() => openCommissionGroupDialog()),
        className: ".commission-group-modal",
        saveText: "保存分组"
      },
      {
        label: "安排分组成员弹窗",
        open: () => page.evaluate(async () => {
          const groups = await commissionQuery("commissionGroups", {}, { page: 1, pageSize: 100 });
          await openCommissionGroupMemberDialog(groups.rows || []);
        }),
        className: ".commission-member-modal",
        saveText: "确认预约"
      },
      {
        label: "规则应用弹窗",
        open: () => page.evaluate(async () => {
          const [groups, versions] = await Promise.all([
            commissionQuery("commissionGroups", {}, { page: 1, pageSize: 100 }),
            commissionQuery("commissionRuleVersions", {}, { page: 1, pageSize: 100 })
          ]);
          const usable = (versions.rows || []).map((row) => ({ ...row, status: "active" }));
          await openCommissionAssignmentDialog(groups.rows || [], usable);
        }),
        className: ".commission-assignment-modal",
        saveText: "保存应用"
      },
      {
        label: "例外调整弹窗",
        open: () => page.evaluate(async (customerId) => {
          await openCommissionAdjustmentDialog(customerId, "NGN");
        }, commissionFixture.customerId),
        className: ".commission-adjustment-modal",
        saveText: "登记调整"
      }
    ];
    for (const dialog of operationDialogs) {
      await dialog.open();
      await page.locator(`.modal${dialog.className}`).waitFor({ state: "visible", timeout: 10000 });
      modalState = await commissionModalState(page);
      assertCommissionModalGeometry(modalState, dialog.label);
      assert(!modalState.saveHidden && !modalState.saveDisabled && modalState.saveText === dialog.saveText,
        `${dialog.label}必须显示正确且可点击的主按钮。`, modalState);
      if (dialog.className === ".commission-assignment-modal") {
        const visibility = await page.evaluate(() => ({
          companyGroupHidden: document.querySelector("[data-field-key='groupId']")?.hidden,
          companyCustomerHidden: document.querySelector("[data-field-key='customerId']")?.hidden
        }));
        assert(visibility.companyGroupHidden && visibility.companyCustomerHidden,
          "公司范围规则应用必须隐藏分组和客户字段。", visibility);
      }
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `commission-modal-${dialog.className.slice(1)}-960x492.png`) });
      await page.locator("#modalCancel").click();
      await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    }

    await page.evaluate(() => {
      openModal("UI-TEST · 应付组成", [], {});
      document.querySelector("#modalBackdrop .modal")?.classList.add("commission-payable-detail-modal");
      dom.modalBody.innerHTML = '<div class="commission-simple-table commission-payable-item-table"><div class="commission-simple-row head"><span>序号</span><span>事件</span><span>来源</span><span>发生时间</span><span>组成金额</span></div></div>';
      configureReadOnlyModal();
    });
    await page.locator(".modal.commission-payable-detail-modal").waitFor({ state: "visible", timeout: 10000 });
    modalState = await commissionModalState(page);
    assertCommissionModalGeometry(modalState, "应付组成弹窗");
    assert(modalState.saveHidden && modalState.cancelText === "关闭", "应付组成必须保持只读。", modalState);
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    await openModule(page, "commissionGroupManage");
    await page.waitForFunction((groupId) => Boolean(document.querySelector(`[data-view-group-members='${groupId}']`)), commissionFixture.groupId, { timeout: 10000 });
    await page.locator(`[data-view-group-members='${commissionFixture.groupId}']`).first().click();
    await page.locator(".modal.commission-group-members-modal").waitFor({ state: "visible", timeout: 10000 });
    const memberCenterState = await page.evaluate(() => {
      const modal = document.querySelector(".modal.commission-group-members-modal");
      const rect = modal?.getBoundingClientRect();
      return {
        rect: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null,
        tabs: [...(modal?.querySelectorAll("[data-member-mode]") || [])].map((button) => button.textContent.trim()),
        nativeDateMonthCount: [...(modal?.querySelectorAll('input[type="date"], input[type="month"]') || [])]
          .filter((node) => getComputedStyle(node).display !== "none").length,
        saveHidden: document.querySelector("#modalSave")?.hidden,
        cancelText: document.querySelector("#modalCancel")?.textContent?.trim()
      };
    });
    assert(memberCenterState.rect && memberCenterState.rect.left >= 0 && memberCenterState.rect.right <= 960
      && memberCenterState.rect.top >= 0 && memberCenterState.rect.bottom <= 492
      && JSON.stringify(memberCenterState.tabs) === JSON.stringify(["当前成员", "待生效安排", "变更历史"]),
    "分组成员管理必须完整位于视口内并提供当前、待生效和历史三个标签。", memberCenterState);
    assert(memberCenterState.nativeDateMonthCount === 0 && memberCenterState.saveHidden && memberCenterState.cancelText === "关闭",
      "成员管理不得显示原生日期月份控件，通用底部只保留关闭。", memberCenterState);
    await page.getByRole("button", { name: "添加 / 转入客户", exact: true }).click();
    const memberCustomerControl = page.locator(".commission-member-add-view .commission-customer-combobox");
    await memberCustomerControl.waitFor({ state: "visible", timeout: 10000 });
    await memberCustomerControl.locator(".smart-select-input").fill((commissionFixture.customerName || "a").slice(0, 1));
    await page.waitForFunction(() => document.querySelectorAll(".smart-select-panel:not(.hidden) .smart-select-option").length > 0, null, { timeout: 10000 });
    const customerDescriptions = await page.locator(".smart-select-panel:not(.hidden) .smart-select-option").evaluateAll((rows) => rows.map((row) => row.dataset.description || ""));
    assert(customerDescriptions.some((description) => description.includes("当前") && description.includes("销售代表")),
      "成员客户远程搜索结果必须展示当前分组和销售代表摘要。", customerDescriptions);
    await page.keyboard.press("Escape");
    assert(await page.locator(".modal.commission-group-members-modal").isVisible(), "关闭客户联想下拉不得误关成员管理弹窗。");
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    await page.evaluate(async (versionId) => {
      const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
      const effectiveFrom = `${parts.find((part) => part.type === "year")?.value}-${parts.find((part) => part.type === "month")?.value}-${parts.find((part) => part.type === "day")?.value}`;
      await mutateDesktopCommissionAction("desktop-commission-rule-publish", {
        versionId,
        effectiveFrom,
        reason: "规则应用主页面布局测试"
      });
      await mutateDesktopCommissionAction("desktop-commission-assignment-save", {
        versionId,
        scopeType: "company",
        effectiveFrom,
        reason: "规则应用主页面布局测试"
      });
    }, commissionFixture.draft.versionId);
    for (const viewport of [{ width: 1280, height: 720 }, { width: 960, height: 492 }]) {
      await page.setViewportSize(viewport);
      await openModule(page, "commissionApplicationManage");
      await page.locator(".commission-application-row:not(.head)").first().waitFor({ state: "visible", timeout: 10000 });
      const applicationLayout = await page.evaluate(() => {
        const pageNode = document.querySelector(".page");
        const table = document.querySelector(".commission-application-table");
        const row = table?.querySelector(".commission-application-row:not(.head)");
        const head = table?.querySelector(".commission-application-row.head");
        const pageRect = pageNode?.getBoundingClientRect();
        const tableRect = table?.getBoundingClientRect();
        return {
          documentHorizontalOverflow: document.documentElement.scrollWidth - innerWidth,
          pageHorizontalOverflow: pageNode ? pageNode.scrollWidth - pageNode.clientWidth : 0,
          tableHorizontalOverflow: table ? table.scrollWidth - table.clientWidth : 0,
          rowHorizontalOverflow: row ? row.scrollWidth - row.clientWidth : 0,
          tableWithinPage: Boolean(pageRect && tableRect && tableRect.left >= pageRect.left - 1 && tableRect.right <= pageRect.right + 1),
          workflowSteps: [...document.querySelectorAll(".commission-workflow-rail button")].map((button) => button.textContent.replace(/\s+/g, " ").trim()),
          activeStep: document.querySelector(".commission-workflow-rail button.active")?.textContent.replace(/\s+/g, " ").trim() || "",
          headDisplay: head ? getComputedStyle(head).display : "",
          labeledCellCount: row?.querySelectorAll("[data-label]").length || 0
        };
      });
      assert(applicationLayout.documentHorizontalOverflow <= 1 && applicationLayout.pageHorizontalOverflow <= 1
        && applicationLayout.tableHorizontalOverflow <= 1 && applicationLayout.rowHorizontalOverflow <= 1
        && applicationLayout.tableWithinPage,
      `规则应用主页面在 ${viewport.width}x${viewport.height} 必须把响应式记录卡限制在页面内。`, applicationLayout);
      assert(applicationLayout.workflowSteps.length === 3 && applicationLayout.activeStep.includes("规则应用")
        && applicationLayout.headDisplay === "none" && applicationLayout.labeledCellCount === 8,
      `规则应用主页面在 ${viewport.width}x${viewport.height} 必须保留三步导航并显示带字段名的完整记录卡。`, applicationLayout);
      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, `commission-main-applications-${viewport.width}x${viewport.height}.png`) });
      }
    }

    const rulesWorkflowButton = page.locator(".commission-workflow-rail button").filter({ hasText: "客户佣金规则" });
    await rulesWorkflowButton.click();
    await page.waitForFunction(() => state.activeModuleId === "commissionRuleManage"
      && state.commissionWorkbenchStep === "rules"
      && document.querySelector(".commission-workflow-rail button.active")?.textContent.includes("客户佣金规则"));
    await openModule(page, "commissionGroupManage");
    await rulesWorkflowButton.click();
    await page.waitForFunction(() => state.activeModuleId === "commissionRuleManage"
      && state.commissionWorkbenchStep === "rules"
      && document.querySelector(".commission-workflow-rail button.active")?.textContent.includes("客户佣金规则"));

    await page.setViewportSize({ width: 1280, height: 720 });
    await openModule(page, "financeAccounts");
    const leakedAppDialog = await page.evaluate(() => ({
      hidden: document.querySelector("#appDialogBackdrop")?.classList.contains("hidden"),
      title: document.querySelector("#appDialogTitle")?.textContent?.trim() || "",
      message: document.querySelector("#appDialogMessage")?.textContent?.trim() || "",
      buttons: [...(document.querySelectorAll("#appDialogBackdrop button") || [])]
        .filter((button) => getComputedStyle(button).display !== "none")
        .map((button) => button.textContent?.trim() || "")
    }));
    assert(leakedAppDialog.hidden, "关闭分组成员管理后不得遗留应用对话框。", leakedAppDialog);
    await page.getByRole("button", { name: "新增账户", exact: true }).click();
    await page.locator("#modalBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    const modalClassIsolation = await page.locator("#modalBackdrop .modal").evaluate((node) => ({
      className: node.className,
      leaked: node.classList.contains("commission-rule-editor-modal")
    }));
    assert(!modalClassIsolation.leaked, "关闭佣金规则编辑器后不得污染后续业务弹窗样式。", modalClassIsolation);
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    await page.evaluate(() => {
      openInfoModal("只读弹窗状态回归");
      dom.modalBody.textContent = "只读内容";
    });
    await page.locator("#modalBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    const readOnlyButtons = await page.evaluate(() => ({
      saveHiddenAttribute: document.querySelector("#modalSave")?.hidden,
      saveHiddenClass: document.querySelector("#modalSave")?.classList.contains("hidden"),
      cancelText: document.querySelector("#modalCancel")?.textContent?.trim()
    }));
    assert(readOnlyButtons.saveHiddenAttribute && readOnlyButtons.saveHiddenClass && readOnlyButtons.cancelText === "关闭",
      "只读弹窗必须隐藏主按钮并将次按钮改为关闭。", readOnlyButtons);
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    await page.evaluate(() => openCommissionGroupDialog());
    await page.locator(".modal.commission-group-modal").waitFor({ state: "visible", timeout: 10000 });
    const restoredCommissionButton = await page.evaluate(() => {
      const button = document.querySelector("#modalSave");
      return {
        hiddenAttribute: button?.hidden,
        hiddenClass: button?.classList.contains("hidden"),
        disabled: button?.disabled,
        text: button?.textContent?.trim()
      };
    });
    assert(!restoredCommissionButton.hiddenAttribute && !restoredCommissionButton.hiddenClass
      && !restoredCommissionButton.disabled && restoredCommissionButton.text === "保存分组",
    "只读弹窗关闭后必须完整恢复佣金提交按钮。", restoredCommissionButton);
    await page.locator("#modalCancel").click();
    await page.locator("#modalBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    await openModule(page, "commissionStats");
    await page.waitForFunction(() => document.querySelector(".commission-table th[data-column-key='settlementStatus']"), null, { timeout: 10000 });
    const commissionTable = await page.evaluate(() => {
      const headers = [...document.querySelectorAll(".commission-table thead th")];
      const expectedSticky = new Set(["id", "name", "earnedAmount", "settlementStatus", "action"]);
      return {
        keys: headers.map((node) => node.dataset.columnKey || ""),
        labels: headers.map((node) => node.textContent.trim()),
        positions: headers.map((node) => ({
          key: node.dataset.columnKey || "",
          position: getComputedStyle(node).position,
          expectedSticky: expectedSticky.has(node.dataset.columnKey || "")
        })),
        actions: [...document.querySelectorAll(".commission-table tbody .operation-column-cell button")].map((node) => node.textContent.trim())
      };
    });
    assert(JSON.stringify(commissionTable.labels) === JSON.stringify([
      "序号", "客户名称", "订单总数", "商品总数", "订单总额", "应收总额", "实收+佣金抵扣", "实收部分", "佣金抵扣部分", "佣金", "结算状态", "操作"
    ]), "客户佣金统计主表必须恢复旧版经营汇总字段。", commissionTable);
    assert(commissionTable.positions.every((item) => item.expectedSticky ? item.position === "sticky" : item.position !== "sticky"),
      "客户佣金统计仅允许指定的左右字段冻结。", commissionTable.positions);
    if (commissionTable.actions.length) assert(commissionTable.actions.includes("结算") && commissionTable.actions.includes("详情"),
      "客户佣金统计操作区必须显示结算和详情。", commissionTable.actions);

    const commissionScrollStates = [];
    for (const position of ["start", "middle", "end"]) {
      const stateAtPosition = await page.evaluate((target) => {
        const wrap = document.querySelector(".commission-table .table-scroll");
        if (!wrap) return null;
        const max = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
        wrap.scrollLeft = target === "start" ? 0 : target === "middle" ? Math.round(max / 2) : max;
        const keys = ["id", "name", "earnedAmount", "settlementStatus", "action"];
        const rects = Object.fromEntries(keys.map((key) => {
          const selector = key === "action" ? ".operation-column-header" : `th[data-column-key='${key}']`;
          const node = wrap.querySelector(selector);
          const rect = node?.getBoundingClientRect();
          return [key, rect ? { left: rect.left, right: rect.right, width: rect.width } : null];
        }));
        const wrapRect = wrap.getBoundingClientRect();
        const overlap = (left, right) => left && right ? Math.max(0, Math.min(left.right, right.right) - Math.max(left.left, right.left)) : 0;
        return {
          target,
          scrollLeft: wrap.scrollLeft,
          max,
          wrap: { left: wrapRect.left, right: wrapRect.right },
          rects,
          leftGap: rects.name ? rects.name.right - wrapRect.left : -1,
          rightGap: rects.action ? wrapRect.right - rects.action.right : -1,
          overlaps: {
            idName: overlap(rects.id, rects.name),
            commissionStatus: overlap(rects.earnedAmount, rects.settlementStatus),
            statusAction: overlap(rects.settlementStatus, rects.action)
          },
          ordinaryHeaders: [...wrap.querySelectorAll("thead th")]
            .filter((node) => !["id", "name", "earnedAmount", "settlementStatus", "action"].includes(node.dataset.columnKey || ""))
            .map((node) => ({ key: node.dataset.columnKey || "", position: getComputedStyle(node).position }))
        };
      }, position);
      assert(stateAtPosition, `客户佣金统计${position}滚动状态不存在。`);
      assert(Math.abs(stateAtPosition.leftGap - 216) <= 2 && Math.abs(stateAtPosition.rightGap) <= 2,
        `客户佣金统计${position}位置的左右冻结列必须贴合表格边缘。`, stateAtPosition);
      assert(Object.values(stateAtPosition.overlaps).every((value) => value <= 1),
        `客户佣金统计${position}位置的冻结列不得重叠。`, stateAtPosition);
      assert(stateAtPosition.ordinaryHeaders.every((item) => item.position !== "sticky"),
        `客户佣金统计${position}位置的普通经营字段必须连续滚动。`, stateAtPosition);
      commissionScrollStates.push(stateAtPosition);
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, `commission-stats-scroll-${position}-1280x720.png`) });
    }
    assert(commissionScrollStates[0].scrollLeft === 0
      && commissionScrollStates[1].scrollLeft > 0
      && Math.abs(commissionScrollStates[2].scrollLeft - commissionScrollStates[2].max) <= 1,
    "客户佣金统计必须能滚动到起点、中段和终点。", commissionScrollStates);

    const detailButton = page.locator(".commission-table tbody .operation-column-cell button", { hasText: "详情" }).first();
    if (await detailButton.count()) {
      await detailButton.click();
      await page.locator(".modal.commission-detail-modal").waitFor({ state: "visible", timeout: 10000 });
      const detailState = await commissionModalState(page);
      assertCommissionModalGeometry(detailState, "客户佣金详情弹窗");
      assert(detailState.saveHidden && detailState.cancelText === "关闭", "客户佣金详情必须保持只读。", detailState);
      const detailLabels = await page.locator(".commission-detail-summary-grid > div > span").evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
      for (const label of ["订单总数", "商品总数", "订单总额", "应收总额", "实收部分", "欠款总额", "计佣基数", "已赚取佣金", "账户充值", "月末待付", "待追偿", "净应付"]) {
        assert(detailLabels.includes(label), `客户佣金详情缺少“${label}”摘要字段。`, detailLabels);
      }
      assert(await page.getByRole("button", { name: "查看完整账本", exact: true }).count() === 1,
        "客户佣金详情必须保留查看完整账本入口。");
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "commission-stats-detail-1280x720.png") });
      await page.locator("#modalCancel").click();
    }

    await page.evaluate(() => {
      appConfirm("普通确认弹窗不应显示空白第三按钮。", { title: "按钮可见性检查" });
    });
    await page.locator("#appDialogBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    await page.waitForFunction(() => !document.querySelector("#appDialogBackdrop")?.classList.contains("motion-layer-pending"), null, { timeout: 10000 });
    const regularDialogButtons = await page.evaluate(() => [...document.querySelectorAll("#appDialogOk, #appDialogCancel, #appDialogTertiary")]
      .filter((node) => {
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      })
      .map((node) => node.textContent.trim()));
    assert(JSON.stringify(regularDialogButtons) === JSON.stringify(["取消", "确定"]),
      "普通确认弹窗只能显示取消和确定按钮，不得保留空白第三按钮。", regularDialogButtons);
    await page.locator("#appDialogCancel").click();
    await page.locator("#appDialogBackdrop").waitFor({ state: "hidden", timeout: 10000 });

    await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.id = "update-install-regression-probe";
      probe.innerHTML = '<button type="button" data-update-install>备份并重启安装</button>';
      document.body.appendChild(probe);
      bindUpdateInstallAction(probe);
    });
    const updateInstallProbe = page.locator("#update-install-regression-probe [data-update-install]");
    await updateInstallProbe.click();
    await page.locator("#appDialogBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    await page.locator("#appDialogOk").click();
    await page.locator("#appDialogBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    const updateFailureDialog = await page.evaluate(() => ({
      title: document.querySelector("#appDialogTitle")?.textContent?.trim() || "",
      message: document.querySelector("#appDialogMessage")?.textContent?.trim() || ""
    }));
    assert(updateFailureDialog.title === "更新操作未完成" && /当前版本未启用|开发模式/.test(updateFailureDialog.message),
      "开发版安装失败必须显示明确的应用内错误弹窗。", updateFailureDialog);
    assert(!updateFailureDialog.message.includes("Error invoking remote method"), "用户可见失败原因不得包含 Electron IPC 技术包装。", updateFailureDialog);
    await page.locator("#appDialogCancel").click();
    await page.locator("#appDialogBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    await page.waitForFunction(() => {
      const button = document.querySelector("#update-install-regression-probe [data-update-install]");
      return button && !button.disabled;
    }, null, { timeout: 10000 });
    await page.evaluate(() => document.querySelector("#update-install-regression-probe")?.remove());

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await page.locator("#appDialogBackdrop:not(.hidden)").waitFor({ timeout: 10000 });
    await page.waitForFunction(() => document.activeElement?.id === "appDialogTertiary", null, { timeout: 10000 });
    const closeFirst = await page.evaluate(() => ({
      title: document.querySelector("#appDialogTitle")?.textContent || "",
      buttons: [...document.querySelectorAll("#appDialogOk, #appDialogCancel, #appDialogTertiary")]
        .filter((node) => !node.classList.contains("hidden")).map((node) => node.textContent.trim()),
      focused: document.activeElement?.textContent?.trim() || ""
    }));
    assert(closeFirst.title === "关闭软件" && JSON.stringify([...closeFirst.buttons].sort()) === JSON.stringify(["取消", "最小化到托盘", "退出软件"].sort())
      && closeFirst.focused === "最小化到托盘", "窗口关闭必须显示应用风格三选一对话框并默认聚焦最小化到托盘。", closeFirst);

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await page.waitForFunction(() => document.activeElement?.id === "appDialogTertiary", null, { timeout: 10000 });
    const closeDuplicate = await page.evaluate(() => ({
      visibleDialogs: document.querySelectorAll("#appDialogBackdrop:not(.hidden)").length,
      focused: document.activeElement?.textContent?.trim() || ""
    }));
    assert(closeDuplicate.visibleDialogs === 1 && closeDuplicate.focused === "最小化到托盘", "重复点击关闭只能聚焦现有对话框，不能创建第二个。", closeDuplicate);
    await page.keyboard.press("Escape");
    await page.locator("#appDialogBackdrop").waitFor({ state: "hidden", timeout: 10000 });
    const stillVisible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible());
    assert(stillVisible, "取消关闭后主窗口必须保持可见。", stillVisible);

    assert(consoleErrors.length === 0, "桌面 UI 专项测试不得产生渲染器错误。", consoleErrors);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try { await withTimeout(app.close(), 10000); }
    catch (error) {
      if (primaryError) primaryError.applicationCloseError = error;
      else throw error;
    }
  }
})().then(() => {
  removeDir(userData); removeDir(chromeData);
  console.log("DESKTOP_UI_SYSTEM_TEST_PASS");
}).catch((error) => { console.error(error.stack || error); process.exit(1); });
