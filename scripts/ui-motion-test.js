const resourceDiagnostics = {};
const fs = require("fs");
const path = require("path");
const { uniqueTestDir, removeDir, finalizeTestResources, closeTestApplication } = require("./test-paths");

function requireFromVendor(name) {
  try { return require(name); }
  catch (_error) { return require(path.join(process.cwd(), "vendor", "test-runner", "node_modules", name)); }
}

const { _electron: electron } = requireFromVendor("playwright");
const electronPath = requireFromVendor("electron");
const cwd = process.cwd();
const testUserData = uniqueTestDir("test-user-data-motion");
const testChromeUserData = uniqueTestDir("test-user-data-motion-chrome");
removeDir(testUserData);
removeDir(testChromeUserData);

function assert(condition, message, detail) {
  if (!condition) throw new Error(detail ? `${message}: ${JSON.stringify(detail)}` : message);
}

function sourceAssertions() {
  const motion = fs.readFileSync(path.join(cwd, "src", "shared", "ui-motion.js"), "utf8");
  const app = fs.readFileSync(path.join(cwd, "src", "renderer", "app.js"), "utf8");
  const ai = fs.readFileSync(path.join(cwd, "src", "renderer", "ai-center.js"), "utf8");
  const mobile = fs.readFileSync(path.join(cwd, "src", "mobile", "mobile.js"), "utf8");
  const mobileCss = fs.readFileSync(path.join(cwd, "src", "mobile", "mobile.css"), "utf8");
  const desktopCss = fs.readFileSync(path.join(cwd, "src", "renderer", "styles.css"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
  assert(motion.includes("node.animate("), "Motion kernel must use native WAAPI");
  const retiredMotionPattern = new RegExp(["motion", "[- ]", "one", "|@", "motion", "one", "|global\\.", "Motion"].join(""), "i");
  assert(!retiredMotionPattern.test(motion + app + ai + mobile), "Retired motion runtime references remain");
  for (const token of ["90", "120", "140", "160", "180", "200", "220", "240", "260"]) assert(motion.includes(`: ${token}`) || motion.includes(`= ${token}`), `Motion token ${token}ms is missing`);
  assert(motion.includes("enterPage") && motion.includes("enterLayer") && motion.includes("leaveLayer"), "Layer/page motion APIs are incomplete");
  assert(motion.includes('type === "work"') && app.includes('return "work"') && desktopCss.includes("ios-work-dialog-in"),
    "Wide working dialogs must use a scale-free motion type in WAAPI and CSS fallbacks");
  assert(motion.includes("enterSummary") && motion.includes("options.onReady"), "Summary motion and transition readiness APIs are incomplete");
  assert(motion.includes('kind === "structural"') && motion.includes("opacity: 0.88"), "Structural root-page motion spec is missing");
  assert(motion.includes("activeAnimations") && motion.includes("willChange"), "Per-element cancellation cleanup is missing");
  assert(motion.includes("options.retain === true") && motion.includes("release"), "Retained exit-frame handles are missing");
  assert(app.includes("leaveBackdrop(backdrop, { retain: true })") && app.includes("backdropMotion.release?.()"),
    "Desktop overlay exits must retain their final frame until the backdrop is hidden");
  assert(app.includes('classList.add("motion-layer-pending")')
    && desktopCss.includes(".modal-backdrop.motion-layer-pending > .modal")
    && desktopCss.includes("visibility: hidden"),
  "Desktop overlay entrances must guard the layer until WAAPI owns its first frame");
  assert(mobile.includes("leaveBackdrop(node, { retain: true })") && mobile.includes("waitForLayerRemoval"),
    "Mobile overlay exits and drag dismissal must retain their final frame until teardown");
  assert(app.includes("await tableRender") || app.includes("Promise.resolve(tableRender)"), "Desktop root entry must wait for render completion");
  assert(app.includes("beginPageTransition") && app.includes("page-transition-pending"), "Desktop root navigation must use an atomic render barrier");
  assert(app.includes("capturePageMotionProfile") && app.includes("pageMotionKindForProfiles"), "Desktop root navigation must adapt to structural layout changes");
  assert(app.includes("motion-summary-group") && app.includes("pageSummaryGroup"), "Desktop summary groups must use the shared semantic marker");
  assert(!app.includes("animatePageLayoutMotion") && !app.includes("capturePageLayoutMotionRects"), "Desktop root navigation must not FLIP incompatible vertical page slots");
  assert(app.includes("await scheduleRowActionRailSync()"), "Desktop root reveal must wait for post-render table rail layout");
  assert(app.includes("await scheduleRowActionRailSync({ immediate: true })"), "Visible table refreshes must compose responsive action rails before yielding to the next frame");
  assert(desktopCss.includes(".page.page-transition-pending") && desktopCss.includes(".page > .table-wrap") && desktopCss.includes("transition: none"),
    "Desktop structural slots must not interpolate layout properties during root navigation");
  assert(ai.includes("duration: 160") && ai.includes('distance: 4'), "AI tab motion must use the 4px/160ms rule");
  assert(desktopCss.includes(".ai-conversation-item { position: relative; min-height: 64px")
    && desktopCss.includes(".ai-conversation-item:focus-within .ai-conversation-tools")
    && desktopCss.includes("min-height: 24px"),
  "AI conversation history must reserve a stable, keyboard-accessible action rail");
  assert(mobile.includes('options.kind === "forward"') && mobile.includes('? "forward"') && mobile.includes('? "back"'), "Mobile detail direction wiring is missing");
  assert(mobile.includes("scheduleMobileViewMotionCleanup") && mobile.includes('classList.remove("view-entering", "view-entering-forward", "view-entering-backward")'), "Mobile root motion cleanup is missing");
  assert(mobile.includes("motion-summary-pending") && mobile.includes("enterMobileSummary"), "Mobile commission summary motion is missing");
  assert(mobileCss.includes(".content.view-entering {") && !mobileCss.includes(".content.view-entering .goods-card"), "Mobile root motion must not stagger every card");
  assert(desktopCss.includes("translate3d(6px, 0, 0)") && motion.includes("x: -8"), "Desktop horizontal page motion rules are missing");
  assert(desktopCss.includes("ios-detail-in") && desktopCss.includes("ios-preview-in"), "CSS fallback must preserve detail/preview layer direction");
  assert(mobileCss.includes("mobile-dialog-in var(--motion-layer)") && mobileCss.includes("translate3d(0, 4px, 0) scale(0.985)"), "Mobile dialog fallback must use the standard 4px/.985 rule");
  assert(packageJson.scripts?.["test:motion"] === "node scripts/ui-motion-test.js", "test:motion script is not registered");
}

async function assertLoginDialogRecovery(page) {
  await page.locator("#loginOverlay").waitFor({ state: "visible", timeout: 10000 });
  await page.evaluate(() => {
    window.__loginDialogRecoveryProbe = openAppDialog({
      title: "Login dialog probe",
      message: "The modal must remain dismissible above authentication.",
      confirm: true
    });
  });
  await page.waitForFunction(() => {
    const backdrop = document.querySelector("#appDialogBackdrop");
    return Boolean(backdrop && !backdrop.classList.contains("hidden") && !backdrop.classList.contains("motion-layer-pending"));
  });
  const blocked = await page.evaluate(() => {
    const login = document.querySelector("#loginOverlay");
    const backdrop = document.querySelector("#appDialogBackdrop");
    const submit = document.querySelector("#loginForm button[type='submit']");
    const rect = submit.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const visibleControls = ["#appDialogOk", "#appDialogCancel", "#appDialogClose"].every((selector) => {
      const node = document.querySelector(selector);
      const box = node?.getBoundingClientRect();
      const style = node ? getComputedStyle(node) : null;
      return Boolean(box?.width && box?.height && style?.display !== "none" && style?.visibility !== "hidden");
    });
    return {
      loginZ: Number.parseInt(getComputedStyle(login).zIndex, 10),
      dialogZ: Number.parseInt(getComputedStyle(backdrop).zIndex, 10),
      hitInsideDialog: Boolean(hit?.closest?.("#appDialogBackdrop")),
      visibleControls
    };
  });
  assert(blocked.dialogZ > blocked.loginZ && blocked.hitInsideDialog,
    "Application dialogs must remain modal above the login screen", blocked);
  assert(blocked.visibleControls, "A login-time application dialog must expose visible dismissal controls", blocked);

  await page.locator("#appDialogClose").click();
  await page.waitForFunction(() => document.querySelector("#appDialogBackdrop")?.classList.contains("hidden"));
  const recovered = await page.evaluate(() => {
    const submit = document.querySelector("#loginForm button[type='submit']");
    const rect = submit.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit === submit || Boolean(submit?.contains(hit));
  });
  assert(recovered, "Closing a login-time dialog must restore the login submit hit target");

  await page.evaluate(() => { window.__loginDialogEscapeProbe = openAppDialog({ title: "Escape probe", message: "Dismiss with Escape" }); });
  await page.waitForFunction(() => !document.querySelector("#appDialogBackdrop")?.classList.contains("hidden"));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelector("#appDialogBackdrop")?.classList.contains("hidden"));
}

async function login(page) {
  await page.evaluate(() => window.desktopAPI?.logout?.()).catch(() => {});
  await page.evaluate(() => localStorage.removeItem("businessManagerCurrentUser"));
  await page.reload();
  await assertLoginDialogRecovery(page);
  await page.locator("#loginUsername").fill("admin");
  await page.locator("#loginPassword").fill("admin123");
  await page.locator("#loginForm button[type='submit']").click();
  await page.locator("#loginOverlay").waitFor({ state: "detached", timeout: 15000 });
  const onboarding = page.locator("#onboardingOverlay");
  if (await onboarding.count() && await onboarding.isVisible().catch(() => false)) {
    // Test fixtures normally start with onboarding complete.  If a clean
    // database presents the wizard, choose the existing fixture path when it
    // is available so the motion test remains data-neutral.
    const existing = onboarding.locator("[data-onboarding-mode='existing']");
    if (await existing.count()) {
      await existing.click();
      await page.locator("[data-onboarding-finish]").click().catch(() => {});
      await onboarding.waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
    }
  }
  await page.waitForFunction(() => typeof state !== "undefined" && Boolean(state.currentUser), null, { timeout: 15000 });
}

async function installProbe(page) {
  await page.evaluate(() => {
    window.__motionRecords = [];
    const nativeAnimate = Element.prototype.animate;
    if (nativeAnimate && !window.__motionNativeAnimate) window.__motionNativeAnimate = nativeAnimate;
    if (!nativeAnimate || window.__motionProbeInstalled) return;
    window.__motionProbeInstalled = true;
    Element.prototype.animate = function motionProbe(keyframes, options) {
      const plainKeyframes = JSON.parse(JSON.stringify(keyframes));
      const record = {
        tag: this.tagName,
        id: this.id || "",
        className: typeof this.className === "string" ? this.className : "",
        isPage: this.matches?.(".page") || false,
        isSummary: this.matches?.(".motion-summary-group") || false,
        summaryChild: !this.matches?.(".motion-summary-group") && Boolean(this.closest?.(".motion-summary-group")),
        isTable: this.matches?.(".table-wrap, table, thead, tbody, tr") || false,
        targetTitle: document.querySelector("#pageTitle")?.textContent || "",
        keyframes: plainKeyframes,
        options: { duration: Number(options?.duration || 0), delay: Number(options?.delay || 0), easing: options?.easing || "" }
      };
      window.__motionRecords.push(record);
      const target = this;
      const animation = nativeAnimate.call(target, keyframes, options);
      Object.defineProperty(record, "animation", { value: animation });
      const nativeCancel = animation.cancel.bind(animation);
      animation.cancel = () => {
        const owner = target.matches?.(".modal-backdrop, .app-dialog-backdrop, .print-preview-backdrop, .sheet-backdrop, .confirm-backdrop")
          ? target
          : target.closest?.(".modal-backdrop, .app-dialog-backdrop, .print-preview-backdrop, .sheet-backdrop, .confirm-backdrop");
        record.cancelled = true;
        record.ownerHiddenWhenCancelled = !target.isConnected
          || Boolean(owner?.classList.contains("hidden"))
          || (owner ? getComputedStyle(owner).display === "none" : false);
        record.opacityWhenCancelled = getComputedStyle(target).opacity;
        return nativeCancel();
      };
      return animation;
    };
  });
}

async function clearProbe(page) {
  await page.evaluate(() => { window.__motionRecords = []; });
}

async function waitForPageSettled(page, moduleId, timeout = 20000) {
  await page.waitForFunction((id) => typeof state !== "undefined" && state.activeModuleId === id, moduleId, { timeout });
  await page.waitForFunction(() => {
    const pageNode = document.querySelector(".page");
    return Boolean(pageNode && document.querySelector("#pageTitle")?.textContent);
  }, null, { timeout });
  await page.waitForTimeout(40);
}

async function waitForRecord(page, predicate, timeout = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const records = await page.evaluate(() => window.__motionRecords || []);
    const record = records.find((item) => {
      if (predicate === "root") return item.isPage;
      if (predicate === "summary") return item.isSummary;
      if (predicate === "usage") return String(item.className).includes("help-reading");
      if (predicate === "ai") return item.id === "aiTabContent";
      if (predicate === "modal") return String(item.className).includes("modal") && !String(item.className).includes("backdrop");
      if (predicate === "work-modal") return String(item.className).includes("order-modal") && !String(item.className).includes("backdrop");
      if (predicate === "detail-modal") return String(item.className).includes("order-detail-modal") && !String(item.className).includes("backdrop");
      if (predicate === "layout-table") return String(item.className).includes("table-wrap");
      return false;
    });
    if (record) return record;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

function firstFrame(record) {
  return Array.isArray(record?.keyframes) ? (record.keyframes[0] || {}) : {};
}

function translateOf(value) {
  const match = String(value || "").match(/translate(?:3d)?\(\s*(-?[\d.]+)(?:px)?\s*,\s*(-?[\d.]+)(?:px)?/);
  return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
}

function rootMotionKind(record) {
  const frame = firstFrame(record);
  const translation = translateOf(frame.transform);
  assert(translation?.y === 0 && !String(frame.transform || "").includes("scale"),
    "Root pages must not move vertically or scale", record);
  if (record.options.duration === 200 && Number(frame.opacity) === 0.94 && translation?.x === 6) return "peer";
  if (record.options.duration === 240 && Number(frame.opacity) === 0.88 && translation?.x === 4) return "structural";
  throw new Error(`Root page used an unknown motion spec: ${JSON.stringify(record)}`);
}

function assertSummaryMotionRecord(record, message = "Summary group used an invalid entrance") {
  const frame = firstFrame(record);
  const translation = translateOf(frame.transform);
  assert(Number(frame.opacity) === 0 && translation?.x === 0 && translation?.y === 3,
    `${message}: first frame must be opacity 0 / translateY(3px)`, record);
  assert(!String(frame.transform || "").includes("scale"), `${message}: summary groups must not scale`, record);
  assert(record.options.duration === 260 && record.options.delay === 16,
    `${message}: summary groups must use 260ms with a 16ms delay`, record);
  assert(record.options.easing === "cubic-bezier(0.22,1,0.36,1)",
    `${message}: summary groups must use the shared iOS easing`, record);
}

async function assertRootPageMotion(page, modules) {
  assert(modules.length === 47,
    "Administrator must expose exactly 47 visible root pages including one customer commission workbench and the seven finance ledger pages", modules.length);
  const current = await page.evaluate(() => state.activeModuleId);
  const ordered = current === modules[0]?.id ? [...modules.slice(1), modules[0]] : modules;
  const seen = [];
  const motionKinds = { peer: 0, structural: 0 };
  for (const module of ordered) {
    await clearProbe(page);
    await page.evaluate(() => {
      window.__rootLayoutShiftValue = 0;
      window.__rootLayoutShiftObserver?.disconnect?.();
      if (typeof PerformanceObserver !== "function") return;
      window.__rootLayoutShiftObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) window.__rootLayoutShiftValue += Number(entry.value || 0);
        }
      });
      window.__rootLayoutShiftObserver.observe({ type: "layout-shift", buffered: false });
    });
    await page.evaluate((id) => { void setActive(id); }, module.id);
    await waitForPageSettled(page, module.id);
    const record = await waitForRecord(page, "root", 20000).catch(() => null);
    assert(record, `Root page ${module.id} did not use the shared entry animation`);
    motionKinds[rootMotionKind(record)] += 1;
    const summaryState = await page.evaluate(() => ({
      marked: Boolean(document.querySelector("#stats.motion-summary-group, #stats .motion-summary-group")),
      records: (window.__motionRecords || []).filter((item) => item.isSummary),
      childRecords: (window.__motionRecords || []).filter((item) => item.summaryChild),
      tableRecords: (window.__motionRecords || []).filter((item) => item.isTable)
    }));
    assert(summaryState.records.length === (summaryState.marked ? 1 : 0),
      `Root page ${module.id} must animate its marked summary group exactly once`, summaryState);
    if (summaryState.records[0]) assertSummaryMotionRecord(summaryState.records[0], `Root page ${module.id}`);
    assert(summaryState.childRecords.length === 0 && summaryState.tableRecords.length === 0,
      `Root page ${module.id} must not animate summary cards or table content`, summaryState);
    await page.waitForFunction(() => document.querySelector(".page")?.getAnimations?.().length === 0, null, { timeout: 3000 });
    await page.waitForFunction(() => [...document.querySelectorAll(".motion-summary-group")]
      .every((node) => node.getAnimations?.().length === 0), null, { timeout: 3000 });
    await page.waitForTimeout(40);
    const cleanup = await page.evaluate(() => {
      const node = document.querySelector(".page");
      const style = node ? getComputedStyle(node) : null;
      return { transform: node?.style.transform || "", opacity: node?.style.opacity || "", willChange: node?.style.willChange || "", computedTransform: style?.transform || "" };
    });
    assert(!cleanup.transform && !cleanup.opacity && !cleanup.willChange, `Root page ${module.id} left inline motion styles`, cleanup);
    const surface = await page.evaluate(() => ({
      active: state.activeModuleId,
      tableModule: state.tableVisibleModuleId || "",
      pending: document.querySelector(".page")?.classList.contains("page-transition-pending"),
      tableAnimations: [...(document.querySelector(".table-wrap")?.getAnimations?.() || [])].length,
      layoutShift: Number(window.__rootLayoutShiftValue || 0)
    }));
    await page.evaluate(() => window.__rootLayoutShiftObserver?.disconnect?.());
    assert(surface.active === module.id && !surface.pending && (!surface.tableModule || surface.tableModule === module.id)
      && surface.tableAnimations === 0 && surface.layoutShift === 0,
      `Root page ${module.id} must reveal only its completed surface`, surface);
    const summaryCleanup = await page.evaluate(() => [...document.querySelectorAll(".motion-summary-group")].map((node) => ({
      pending: node.classList.contains("motion-summary-pending"),
      revealing: node.classList.contains("motion-summary-revealing"),
      transform: node.style.transform,
      opacity: node.style.opacity,
      willChange: node.style.willChange
    })));
    assert(summaryCleanup.every((item) => !item.pending && !item.revealing && !item.transform && !item.opacity && !item.willChange),
      `Root page ${module.id} left summary motion state behind`, summaryCleanup);
    seen.push(module.id);
  }
  assert(motionKinds.peer > 0 && motionKinds.structural > 0,
    "Root-page traversal must exercise both standard and structural motion", motionKinds);
  return seen;
}

async function assertRapidSwitch(page, modules) {
  const ids = modules.filter((item) => !["goodsMaintain", "usageGuide", "aiAssistant"].includes(item.id)).slice(0, 3).map((item) => item.id);
  assert(ids.length === 3, "Rapid switch fixture needs three ordinary root pages");
  await clearProbe(page);
  await page.evaluate((values) => values.forEach((id) => { void setActive(id); }), ids);
  await waitForPageSettled(page, ids[2], 20000);
  await page.waitForFunction(() => {
    const pageNode = document.querySelector(".page");
    const summaryGroups = [...document.querySelectorAll(".motion-summary-group")];
    return Boolean(pageNode)
      && !pageNode.classList.contains("page-transition-pending")
      && (pageNode.getAnimations?.().length || 0) === 0
      && summaryGroups.every((node) => !node.classList.contains("motion-summary-pending")
        && !node.classList.contains("motion-summary-revealing")
        && (node.getAnimations?.().length || 0) === 0
        && !node.style.transform
        && !node.style.opacity
        && !node.style.willChange);
  }, null, { timeout: 5000 });
  const result = await page.evaluate((values) => ({
    active: state.activeModuleId,
    title: document.querySelector("#pageTitle")?.textContent || "",
    staleB: document.body.textContent.includes(values[1]),
    pending: document.querySelector(".page")?.classList.contains("page-transition-pending"),
    animations: document.querySelector(".page")?.getAnimations?.().length || 0,
    inline: document.querySelector(".page")?.getAttribute("style") || "",
    summaryState: [...document.querySelectorAll(".motion-summary-group")].map((node) => ({
      pending: node.classList.contains("motion-summary-pending"),
      revealing: node.classList.contains("motion-summary-revealing"),
      animations: node.getAnimations?.().length || 0,
      transform: node.style.transform,
      opacity: node.style.opacity,
      willChange: node.style.willChange
    }))
  }), ids);
  assert(result.active === ids[2] && !result.pending && result.animations === 0 && !result.inline
    && result.summaryState.every((item) => !item.pending && !item.revealing && item.animations === 0 && !item.transform && !item.opacity && !item.willChange),
    "Rapid A→B→C switching must settle only on C", result);
}

async function assertOrderSummaryReveal(page, modules) {
  const ids = new Set(modules.map((item) => item.id));
  if (!ids.has("orderTrash") || !ids.has("orderManage")) return;
  await page.evaluate(() => { void setActive("orderTrash"); });
  await waitForPageSettled(page, "orderTrash", 20000);
  await page.waitForTimeout(300);
  await clearProbe(page);
  await page.evaluate(() => { void setActive("orderManage"); });
  await waitForPageSettled(page, "orderManage", 20000);
  const summary = await waitForRecord(page, "summary", 10000);
  assert(summary, "orderTrash -> orderManage must reveal the order summary as one group");
  assertSummaryMotionRecord(summary, "orderTrash -> orderManage");
  const records = await page.evaluate(() => window.__motionRecords || []);
  assert(records.filter((item) => item.isSummary).length === 1
    && !records.some((item) => item.summaryChild || item.isTable),
    "Order summary reveal must not stagger cards or move the table", records);
  await page.waitForFunction(() => {
    const node = document.querySelector("#stats .motion-summary-group, #stats.motion-summary-group");
    return Boolean(node && node.getAnimations?.().length === 0);
  }, null, { timeout: 3000 });
  const settled = await page.evaluate(() => {
    const node = document.querySelector("#stats .motion-summary-group, #stats.motion-summary-group");
    return {
      pending: node?.classList.contains("motion-summary-pending"),
      revealing: node?.classList.contains("motion-summary-revealing"),
      transform: node?.style.transform || "",
      opacity: node?.style.opacity || "",
      willChange: node?.style.willChange || ""
    };
  });
  assert(!settled.pending && !settled.revealing && !settled.transform && !settled.opacity && !settled.willChange,
    "Order summary reveal must clean all temporary state", settled);

  await clearProbe(page);
  await page.evaluate(() => renderTableAndStats());
  await page.waitForTimeout(320);
  const refreshRecords = await page.evaluate(() => window.__motionRecords.filter((item) => item.isSummary));
  assert(refreshRecords.length === 0, "Same-page data refresh must not replay the summary entrance", refreshRecords);
}

async function assertDifferentLayoutTransition(page, modules) {
  const hasReturnPair = modules.some((item) => item.id === "returnService") && modules.some((item) => item.id === "returnAssociations");
  if (!hasReturnPair) return;
  await page.evaluate(() => { void setActive("returnService"); });
  await waitForPageSettled(page, "returnService");
  await page.waitForTimeout(220);
  await clearProbe(page);
  await page.evaluate(() => {
    window.__motionLayoutShiftValue = 0;
    window.__motionLayoutShiftObserver?.disconnect?.();
    if (typeof PerformanceObserver !== "function") return;
    window.__motionLayoutShiftObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) window.__motionLayoutShiftValue += Number(entry.value || 0);
      }
    });
    window.__motionLayoutShiftObserver.observe({ type: "layout-shift", buffered: false });
  });
  await page.evaluate(() => { void setActive("returnAssociations"); });
  const immediate = await page.evaluate(() => ({
    pending: document.querySelector(".page")?.classList.contains("page-transition-pending"),
    head: document.querySelector("#tableHead")?.textContent || "",
    body: document.querySelector("#tableBody")?.textContent || ""
  }));
  assert(!immediate.head.includes("负责销售代表") && !immediate.body.includes("RT-"),
    "A root switch must remove the previous table before the target render completes", immediate);
  await waitForPageSettled(page, "returnAssociations");
  const root = await waitForRecord(page, "root", 5000);
  const records = await page.evaluate(() => window.__motionRecords || []);
  assert(!records.some((item) => String(item.className).includes("table-wrap")),
    "Incompatible root layouts must not animate the shared table vertically", records);
  assert(root, "Different root layouts must use the shared root entry", root);
  rootMotionKind(root);
  await page.waitForTimeout(260);
  const settled = await page.evaluate(() => ({
    pending: document.querySelector(".page")?.classList.contains("page-transition-pending"),
    transform: document.querySelector(".table-wrap")?.style.transform || "",
    animations: document.querySelector(".table-wrap")?.getAnimations?.().length || 0,
    layoutShift: Number(window.__motionLayoutShiftValue || 0)
  }));
  await page.evaluate(() => window.__motionLayoutShiftObserver?.disconnect?.());
  assert(!settled.pending && !settled.transform && settled.animations === 0 && settled.layoutShift === 0,
    "Root layout barrier must settle without a post-reveal layout shift", settled);
}

async function assertStructuralStatsTransition(page, modules) {
  const ids = new Set(modules.map((item) => item.id));
  if (!ids.has("salesRanking") || !ids.has("commissionStats")) return;
  for (const [source, target] of [["salesRanking", "commissionStats"], ["commissionStats", "salesRanking"]]) {
    await page.evaluate((id) => { void setActive(id); }, source);
    await waitForPageSettled(page, source, 20000);
    await page.waitForTimeout(260);
    await clearProbe(page);
    await page.evaluate((id) => { void setActive(id); }, target);
    await waitForPageSettled(page, target, 20000);
    const record = await waitForRecord(page, "root", 10000);
    assert(record && rootMotionKind(record) === "structural",
      `${source} -> ${target} must soften the large statistics-layout change`, record);
    await page.waitForFunction(() => document.querySelector(".page")?.getAnimations?.().length === 0, null, { timeout: 3000 });
    const settled = await page.evaluate(() => ({
      pending: document.querySelector(".page")?.classList.contains("page-transition-pending"),
      transform: document.querySelector(".page")?.style.transform || "",
      opacity: document.querySelector(".page")?.style.opacity || "",
      willChange: document.querySelector(".page")?.style.willChange || ""
    }));
    assert(!settled.pending && !settled.transform && !settled.opacity && !settled.willChange,
      `${source} -> ${target} must fully clean up structural motion`, settled);
  }
}

async function assertUsageAndAiMotion(page) {
  await page.evaluate(() => { void setActive("usageGuide"); });
  await waitForPageSettled(page, "usageGuide");
  await page.waitForTimeout(220);
  await clearProbe(page);
  await page.locator(".help-category-link").first().click();
  await page.locator(".help-topic").first().waitFor({ state: "visible", timeout: 10000 });
  const forward = await waitForRecord(page, "usage", 5000);
  const forwardTranslation = translateOf(firstFrame(forward).transform);
  assert(forward.options.duration === 220 && forwardTranslation?.x === 10 && forwardTranslation?.y === 0, "Tutorial category entry must move forward from +10px", forward);
  await clearProbe(page);
  await page.locator(".help-navigation").getByRole("button", { name: "教程首页", exact: true }).click();
  await page.locator(".help-category-link").first().waitFor({ state: "visible", timeout: 10000 });
  const back = await waitForRecord(page, "usage", 5000);
  const backTranslation = translateOf(firstFrame(back).transform);
  assert(back.options.duration === 180 && backTranslation?.x === -8 && backTranslation?.y === 0, "Tutorial return must move back from -8px", back);

  await page.evaluate(() => { void setActive("aiAssistant"); });
  await waitForPageSettled(page, "aiAssistant", 20000);
  await page.locator("#aiTopTabs").waitFor({ state: "visible", timeout: 15000 });
  await page.waitForTimeout(250);
  await clearProbe(page);
  await page.locator("#aiTopTabs [data-tab='tutorial']").click();
  const aiForward = await waitForRecord(page, "ai", 10000);
  const aiForwardTranslation = translateOf(firstFrame(aiForward).transform);
  assert(aiForward.options.duration === 160 && Math.abs(aiForwardTranslation?.x || 0) === 4 && aiForwardTranslation?.y === 0, "AI tabs must use ±4px/160ms", aiForward);
  await clearProbe(page);
  await page.locator("#aiTopTabs [data-tab='chat']").click();
  const aiBack = await waitForRecord(page, "ai", 10000);
  const aiBackTranslation = translateOf(firstFrame(aiBack).transform);
  assert(aiBack.options.duration === 160 && aiBackTranslation?.x === -4 && aiBackTranslation?.y === 0, "AI reverse tabs must move -4px/160ms", aiBack);
}

async function assertLayerTypes(page) {
  await clearProbe(page);
  await page.evaluate(() => {
    openModal("motion dialog", [{ key: "value", label: "value", type: "text" }], {});
  });
  const dialog = await waitForRecord(page, "modal", 5000);
  const dialogFrame = firstFrame(dialog);
  assert(dialog.options.duration === 220 && String(dialogFrame.transform).includes("scale(0.985)"), "Normal dialogs must use the 4px/.985 entrance", dialog);
  await page.evaluate(() => closeModal());
  await page.waitForTimeout(220);

  await clearProbe(page);
  await page.evaluate(() => {
    openModal("motion work dialog", [{ key: "value", label: "value", type: "text" }], {});
    document.querySelector(".modal")?.classList.add("order-modal");
  });
  const work = await waitForRecord(page, "work-modal", 5000);
  const workFrame = firstFrame(work);
  const workTranslation = translateOf(workFrame.transform);
  assert(work.options.duration === 220 && workTranslation?.x === 0 && workTranslation?.y === 4
    && !String(workFrame.transform).includes("scale"),
  "Wide working dialogs must fade from 4px without horizontal scaling", work);
  await page.evaluate(() => closeModal());
  await page.waitForTimeout(220);

  await clearProbe(page);
  await page.evaluate(() => {
    openModal("motion detail", [{ key: "value", label: "value", type: "text" }], {});
    document.querySelector(".modal")?.classList.add("order-detail-modal");
  });
  const detail = await waitForRecord(page, "detail-modal", 5000);
  const detailFrame = firstFrame(detail);
  const detailTranslation = translateOf(detailFrame.transform);
  assert(detail.options.duration === 220 && detailTranslation?.x === 10 && detailTranslation?.y === 0 && !String(detailFrame.transform).includes("scale"), "Detail dialogs must use horizontal forward motion", detail);
  await page.evaluate(() => closeModal());
  await page.waitForTimeout(220);

  await clearProbe(page);
  const layerRecords = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "motion-layer-fixture";
    document.body.appendChild(host);
    const make = async (type) => {
      const node = document.createElement("div");
      node.className = `motion-${type}`;
      host.appendChild(node);
      const motion = BusinessUIMotion.enterLayer(node, { type });
      await motion.finished;
    };
    await make("popover");
    await make("sheet");
    await make("bottom-sheet");
    host.remove();
    return true;
  });
  assert(layerRecords, "Layer fixture did not execute");
  const records = await page.evaluate(() => window.__motionRecords.filter((item) => item.className.startsWith("motion-")));
  const popover = records.find((item) => item.className === "motion-popover");
  const sheet = records.find((item) => item.className === "motion-sheet");
  const bottom = records.find((item) => item.className === "motion-bottom-sheet");
  assert(popover?.options.duration === 140 && String(firstFrame(popover).transform).includes("-4px"), "Popover must use 140ms anchored motion", popover);
  assert(sheet?.options.duration === 260 && String(firstFrame(sheet).transform).includes("18px"), "Desktop sheets must use 260ms/18px motion", sheet);
  assert(bottom?.options.duration === 260 && String(firstFrame(bottom).transform).includes("100%"), "Bottom sheets must enter from the bottom edge", bottom);
}

async function assertAtomicOverlayEntrances(page) {
  const cases = ["work", "app-dialog", "preview"];
  for (const kind of cases) {
    await clearProbe(page);
    const immediate = await page.evaluate((overlayKind) => new Promise((resolve) => {
      requestAnimationFrame(() => {
        if (overlayKind === "app-dialog") {
          window.__motionTestDialog = openAppDialog({ title: "atomic entrance", message: "guarded", confirm: true });
        } else if (overlayKind === "preview") {
          openPrintPreview({ title: "atomic entrance", sheetHtml: "<section><strong>guarded</strong></section>" });
        } else {
          openModal("atomic entrance", [{ key: "value", label: "value", type: "text" }], {});
          document.querySelector(".modal")?.classList.add("order-modal");
        }
        const selector = overlayKind === "app-dialog"
          ? "#appDialogBackdrop"
          : overlayKind === "preview"
            ? "#printPreviewBackdrop"
            : "#modalBackdrop";
        const backdrop = document.querySelector(selector);
        const layer = backdrop?.firstElementChild;
        const style = layer ? getComputedStyle(layer) : null;
        resolve({
          selector,
          hidden: backdrop?.classList.contains("hidden") || false,
          pending: backdrop?.classList.contains("motion-layer-pending") || false,
          visibility: style?.visibility || "",
          opacity: Number(style?.opacity || 1),
          pointerEvents: style?.pointerEvents || "",
          layerAnimations: layer?.getAnimations?.().length || 0
        });
      });
    }), kind);
    assert(!immediate.hidden && immediate.pending && immediate.visibility === "hidden"
      && immediate.opacity === 0 && immediate.pointerEvents === "none" && immediate.layerAnimations === 0,
    `${kind} exposed its completed layer before the entrance start frame`, immediate);

    await page.waitForFunction((selector) => {
      const backdrop = document.querySelector(selector);
      const layer = backdrop?.firstElementChild;
      const layerClassName = String(layer?.className || "");
      const entranceRecorded = (window.__motionRecords || []).some((item) =>
        String(item.className || "") === layerClassName
        && Number(item.options?.duration || 0) > 0
        && !layerClassName.includes("backdrop"));
      return Boolean(backdrop && !backdrop.classList.contains("motion-layer-pending") && entranceRecorded);
    }, immediate.selector, { timeout: 5000 });
    const started = await page.evaluate((selector) => {
      const backdrop = document.querySelector(selector);
      const layer = backdrop?.firstElementChild;
      const style = layer ? getComputedStyle(layer) : null;
      const record = (window.__motionRecords || []).find((item) => {
        const className = String(item.className || "");
        return className === String(layer?.className || "") && !className.includes("backdrop");
      });
      return {
        pending: backdrop?.classList.contains("motion-layer-pending") || false,
        visibility: style?.visibility || "",
        opacity: Number(style?.opacity || 1),
        duration: Number(record?.options?.duration || 0),
        firstFrame: Array.isArray(record?.keyframes) ? record.keyframes[0] : null
      };
    }, immediate.selector);
    assert(!started.pending && started.visibility === "visible" && started.firstFrame
      && Number(started.firstFrame.opacity ?? 1) < 1 && started.duration > 0,
    `${kind} did not reveal through its animated start frame`, started);

    if (kind === "app-dialog") await page.evaluate(() => closeAppDialog(false));
    else if (kind === "preview") await page.evaluate(() => closePrintPreview());
    else await page.evaluate(() => closeModal());
    await page.waitForFunction((selector) => document.querySelector(selector)?.classList.contains("hidden"), immediate.selector, { timeout: 2500 });
  }

  const rapid = await page.evaluate(() => {
    openModal("atomic immediate close", [{ key: "value", label: "value", type: "text" }], {});
    closeModal();
    const backdrop = document.querySelector("#modalBackdrop");
    return {
      hidden: backdrop?.classList.contains("hidden") || false,
      pending: backdrop?.classList.contains("motion-layer-pending") || false,
      animations: backdrop?.getAnimations?.().length || 0,
      layerAnimations: backdrop?.firstElementChild?.getAnimations?.().length || 0
    };
  });
  assert(rapid.hidden && !rapid.pending && rapid.animations === 0 && rapid.layerAnimations === 0,
    "An overlay closed before its first frame must tear down synchronously", rapid);
}

async function assertAiConversationActionHitTargets(page) {
  await page.evaluate(() => {
    const list = document.querySelector("#aiConversationList");
    if (!list) throw new Error("AI conversation list is unavailable");
    window.__aiConversationHitProbe = { pin: 0, delete: 0 };
    list.innerHTML = "";
    for (let index = 0; index < 4; index += 1) {
      const item = document.createElement("div");
      item.className = `ai-conversation-item${index === 0 ? " active" : ""}`;
      item.dataset.aiProbeItem = String(index);
      const open = document.createElement("button");
      open.type = "button";
      open.className = "ai-conversation-open";
      open.innerHTML = `<span class="ai-conversation-title">Probe conversation ${index + 1} with a long title</span><span class="ai-conversation-time">2026/7/${27 - index}</span>`;
      const tools = document.createElement("div");
      tools.className = "ai-conversation-tools";
      const pin = document.createElement("button");
      pin.type = "button";
      pin.dataset.aiProbeAction = "pin";
      pin.textContent = "置顶";
      pin.onclick = () => { window.__aiConversationHitProbe.pin += 1; };
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "danger";
      remove.dataset.aiProbeAction = "delete";
      remove.textContent = "删除";
      remove.onclick = () => { window.__aiConversationHitProbe.delete += 1; };
      tools.append(pin, remove);
      item.append(open, tools);
      list.appendChild(item);
    }
  });

  const geometry = await page.evaluate(() => [...document.querySelectorAll("#aiConversationList .ai-conversation-item")].map((item, index, items) => {
    const itemRect = item.getBoundingClientRect();
    const openRect = item.querySelector(".ai-conversation-open").getBoundingClientRect();
    const toolsRect = item.querySelector(".ai-conversation-tools").getBoundingClientRect();
    const buttons = [...item.querySelectorAll(".ai-conversation-tools button")].map((node) => {
      const rect = node.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height };
    });
    return {
      index,
      top: itemRect.top,
      bottom: itemRect.bottom,
      height: itemRect.height,
      openHeight: openRect.height,
      toolsTop: toolsRect.top,
      toolsBottom: toolsRect.bottom,
      nextTop: items[index + 1]?.getBoundingClientRect().top || null,
      buttons
    };
  }));
  assert(geometry.length === 4 && geometry.every((row) => row.height >= 63.5 && row.openHeight >= 63.5
    && row.toolsTop >= row.top && row.toolsBottom <= row.bottom
    && row.buttons.length === 2 && row.buttons.every((button) => button.height >= 23.5 && button.bottom <= row.bottom)
    && (row.nextTop === null || row.nextTop >= row.bottom)),
  "AI conversation actions must remain fully inside their own stable-height row", geometry);

  for (const action of ["pin", "delete"]) {
    const item = page.locator('#aiConversationList .ai-conversation-item[data-ai-probe-item="0"]');
    assert(await item.count() === 1, "AI conversation hit-test fixture item is ambiguous");
    const itemBox = await item.boundingBox();
    await page.mouse.move(itemBox.x + 8, itemBox.y + itemBox.height / 2);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#aiConversationList [data-ai-probe-item="0"] .ai-conversation-tools')).visibility === "visible");
    const control = item.locator(`[data-ai-probe-action="${action}"]`);
    assert(await control.count() === 1, `AI ${action} control is ambiguous`);
    const box = await control.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const target = await page.evaluate(({ x, y }) => {
      const node = document.elementFromPoint(x, y);
      return {
        action: node?.dataset?.aiProbeAction || "",
        item: node?.closest?.(".ai-conversation-item")?.dataset?.aiProbeItem || "",
        hovered: document.querySelector('#aiConversationList [data-ai-probe-item="0"]')?.matches(":hover") || false
      };
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert(target.action === action && target.item === "0" && target.hovered,
      `Pointer left the current AI conversation while moving to ${action}`, target);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }
  const hits = await page.evaluate(() => window.__aiConversationHitProbe);
  assert(hits.pin === 1 && hits.delete === 1, "AI conversation action buttons did not receive their clicks", hits);
}

async function assertAtomicOverlayExits(page) {
  const cases = ["dialog", "detail", "app-dialog", "preview"];
  for (const kind of cases) {
    await page.evaluate((overlayKind) => {
      if (overlayKind === "app-dialog") {
        window.__motionTestDialog = openAppDialog({ title: "motion confirm", message: "atomic exit", confirm: true });
        return;
      }
      if (overlayKind === "preview") {
        openPrintPreview({ title: "motion preview", sheetHtml: "<section><strong>atomic exit</strong></section>" });
        return;
      }
      openModal("motion exit", [{ key: "value", label: "value", type: "text" }], {});
      if (overlayKind === "detail") document.querySelector(".modal")?.classList.add("order-detail-modal");
    }, kind);
    await page.waitForFunction((overlayKind) => {
      const selector = overlayKind === "app-dialog"
        ? "#appDialogBackdrop"
        : overlayKind === "preview"
          ? "#printPreviewBackdrop"
          : "#modalBackdrop";
      const backdrop = document.querySelector(selector);
      const layer = backdrop?.firstElementChild;
      return Boolean(backdrop
        && !backdrop.classList.contains("hidden")
        && !backdrop.classList.contains("motion-layer-pending")
        && (backdrop.getAnimations?.().length || 0) === 0
        && (layer?.getAnimations?.().length || 0) === 0);
    }, kind, { timeout: 5000 });
    await clearProbe(page);
    await page.evaluate((overlayKind) => {
      if (overlayKind === "app-dialog") closeAppDialog(false);
      else if (overlayKind === "preview") closePrintPreview();
      else closeModal();
    }, kind);

    if (kind === "detail" || kind === "preview") {
      const middle = await page.evaluate(async (overlayKind) => {
        const selector = overlayKind === "preview" ? "#printPreviewBackdrop" : "#modalBackdrop";
        const backdrop = document.querySelector(selector);
        const started = performance.now();
        let exitRecord = null;
        while (!exitRecord && performance.now() - started < 2000) {
          exitRecord = (window.__motionRecords || []).find((item) => item.id === backdrop?.id && Number(item.keyframes?.at?.(-1)?.opacity) === 0);
          if (!exitRecord) await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        await exitRecord?.animation?.finished?.catch(() => undefined);
        return {
          hidden: backdrop?.classList.contains("hidden") || false,
          opacity: Number(getComputedStyle(backdrop).opacity),
          pointerEvents: backdrop?.style.pointerEvents || ""
        };
      }, kind);
      assert(middle.hidden || middle.opacity <= 0.02,
        `${kind} backdrop rebounded after its shorter exit finished`, middle);
      assert(middle.hidden || middle.pointerEvents === "none",
        `${kind} overlay accepted input while waiting for atomic teardown`, middle);
    }

    await page.waitForFunction((overlayKind) => {
      const selector = overlayKind === "app-dialog"
        ? "#appDialogBackdrop"
        : overlayKind === "preview"
          ? "#printPreviewBackdrop"
          : "#modalBackdrop";
      return document.querySelector(selector)?.classList.contains("hidden");
    }, kind, { timeout: 2500 });
    await page.waitForTimeout(20);
    const result = await page.evaluate((overlayKind) => {
      const selector = overlayKind === "app-dialog"
        ? "#appDialogBackdrop"
        : overlayKind === "preview"
          ? "#printPreviewBackdrop"
          : "#modalBackdrop";
      const backdrop = document.querySelector(selector);
      const layer = backdrop?.firstElementChild;
      const records = (window.__motionRecords || []).filter((item) => {
        const frames = Array.isArray(item.keyframes) ? item.keyframes : [];
        const last = frames[frames.length - 1] || {};
        return Number(last.opacity) === 0 || String(last.transform || "").includes("100%");
      });
      return {
        hidden: backdrop?.classList.contains("hidden") || false,
        backdropAnimations: backdrop?.getAnimations?.().length || 0,
        layerAnimations: layer?.getAnimations?.().length || 0,
        backdropStyle: {
          opacity: backdrop?.style.opacity || "",
          transform: backdrop?.style.transform || "",
          willChange: backdrop?.style.willChange || "",
          pointerEvents: backdrop?.style.pointerEvents || ""
        },
        layerStyle: {
          opacity: layer?.style.opacity || "",
          transform: layer?.style.transform || "",
          willChange: layer?.style.willChange || ""
        },
        exitRecords: records
      };
    }, kind);
    assert(result.hidden, `${kind} backdrop was not hidden after exit`, result);
    assert(result.exitRecords.length === 2, `${kind} must animate one backdrop and one layer exit`, result.exitRecords);
    assert(result.exitRecords.every((record) => record.cancelled && record.ownerHiddenWhenCancelled),
      `${kind} released a filled exit frame before its owner was hidden`, result.exitRecords);
    assert(result.backdropAnimations === 0 && result.layerAnimations === 0,
      `${kind} left retained animations after teardown`, result);
    assert(Object.values(result.backdropStyle).every((value) => !value) && Object.values(result.layerStyle).every((value) => !value),
      `${kind} left temporary motion styles after teardown`, result);
  }

  await page.evaluate(() => {
    openModal("motion rapid close", [{ key: "value", label: "value", type: "text" }], {});
    document.querySelector(".modal")?.classList.add("order-detail-modal");
  });
  await page.waitForFunction(() => {
    const backdrop = document.querySelector("#modalBackdrop");
    return Boolean(backdrop && !backdrop.classList.contains("hidden")
      && !backdrop.classList.contains("motion-layer-pending")
      && backdrop.getAnimations?.().length === 0
      && backdrop.firstElementChild?.getAnimations?.().length === 0);
  }, null, { timeout: 3000 });
  await page.evaluate(() => closeModal());
  await page.waitForFunction(() => {
    const backdrop = document.querySelector("#modalBackdrop");
    return Boolean((backdrop?.getAnimations?.().length || 0) > 0
      && (backdrop?.firstElementChild?.getAnimations?.().length || 0) > 0);
  }, null, { timeout: 2000 });
  await page.evaluate(() => openModal("motion reopened", [{ key: "value", label: "value", type: "text" }], {}));
  await page.waitForFunction(() => {
    const backdrop = document.querySelector("#modalBackdrop");
    return Boolean(backdrop && !backdrop.classList.contains("hidden")
      && !backdrop.classList.contains("motion-layer-pending")
      && document.querySelector("#modalTitle")?.textContent === "motion reopened"
      && backdrop.getAnimations?.().length === 0
      && backdrop.firstElementChild?.getAnimations?.().length === 0);
  }, null, { timeout: 3000 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const reopened = await page.evaluate(() => ({
    hidden: document.querySelector("#modalBackdrop")?.classList.contains("hidden") || false,
    title: document.querySelector("#modalTitle")?.textContent || "",
    backdropAnimations: document.querySelector("#modalBackdrop")?.getAnimations?.().length || 0,
    layerAnimations: document.querySelector("#modalBackdrop")?.firstElementChild?.getAnimations?.().length || 0
  }));
  assert(!reopened.hidden && reopened.title === "motion reopened" && reopened.backdropAnimations === 0 && reopened.layerAnimations === 0,
    "Rapid close/reopen allowed a stale exit to hide or animate the new dialog", reopened);
  await page.evaluate(() => closeModal());
  await page.waitForTimeout(220);
}

async function assertFlipAndReducedMotion(page) {
  await clearProbe(page);
  const flip = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "motion-flip-fixture";
    document.body.appendChild(host);
    for (let index = 0; index < 41; index += 1) {
      const node = document.createElement("div");
      node.dataset.motionKey = String(index);
      node.textContent = String(index);
      host.appendChild(node);
    }
    const before = BusinessUIMotion.captureLayout(host);
    [...host.children].reverse().forEach((node) => host.appendChild(node));
    BusinessUIMotion.animateLayout(host, before);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    host.remove();
    return true;
  });
  assert(flip, "FLIP fixture did not execute");
  const flipRecords = await page.evaluate(() => window.__motionRecords.filter((item) => item.id === "motion-flip-fixture"));
  assert(flipRecords.length === 1 && flipRecords[0].options.duration === 120, "FLIP lists over 40 items must fade once at the container", flipRecords);

  const modules = await page.evaluate(() => allowedModules().map(({ id }) => id));
  if (modules.includes("orderTrash") && modules.includes("orderManage")) {
    await page.evaluate(() => { void setActive("orderTrash"); });
    await waitForPageSettled(page, "orderTrash");
    await page.waitForTimeout(300);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await clearProbe(page);
  const active = await page.evaluate(() => state.activeModuleId);
  const target = modules.includes("orderManage") && active !== "orderManage"
    ? "orderManage"
    : modules.find((id) => id !== active);
  await page.evaluate((id) => { void setActive(id); }, target);
  await waitForPageSettled(page, target);
  await page.waitForTimeout(80);
  const reduced = await page.evaluate(() => {
    const node = document.querySelector(".page");
    const summary = document.querySelector("#stats.motion-summary-group, #stats .motion-summary-group");
    const summaryStyle = summary ? getComputedStyle(summary) : null;
    return {
      records: window.__motionRecords.length,
      animations: node?.getAnimations?.().length || 0,
      style: node?.getAttribute("style") || "",
      summaryPending: summary?.classList.contains("motion-summary-pending") || false,
      summaryRevealing: summary?.classList.contains("motion-summary-revealing") || false,
      summaryOpacity: summaryStyle?.opacity || "1",
      summaryTransform: summaryStyle?.transform || "none",
      summaryAnimations: summary?.getAnimations?.().length || 0
    };
  });
  assert(reduced.records === 0 && reduced.animations === 0 && !reduced.style
    && !reduced.summaryPending && !reduced.summaryRevealing && reduced.summaryOpacity === "1"
    && reduced.summaryTransform === "none" && reduced.summaryAnimations === 0,
    "Reduced motion must skip spatial animation and reveal summaries immediately", reduced);
  await page.emulateMedia({ reducedMotion: "no-preference" });
}

(async () => {
  sourceAssertions();
  let app;
  let page;
  let primaryError = null, primaryFailed = false, successArgs = null;
  try {
    app = await electron.launch({
      executablePath: electronPath,
      args: ["--disable-gpu", "--disable-gpu-sandbox", "--disable-gpu-compositing", "--in-process-gpu", `--user-data-dir=${testChromeUserData}`, cwd],
      cwd,
      env: { ...process.env, BUSINESS_MANAGER_USER_DATA: testUserData, BUSINESS_MANAGER_DISABLE_GPU: "1", BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: "1" }
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    page.on("dialog", (dialog) => dialog.accept().catch(() => {}));
    await login(page);
    await installProbe(page);
    const modules = await page.evaluate(() => allowedModules().map(({ id, title }) => ({ id, title })));
    await assertRootPageMotion(page, modules);
    await assertOrderSummaryReveal(page, modules);
    await assertStructuralStatsTransition(page, modules);
    await assertDifferentLayoutTransition(page, modules);
    await assertRapidSwitch(page, modules);
    await assertUsageAndAiMotion(page);
    await assertAiConversationActionHitTargets(page);
    await assertLayerTypes(page);
    await assertAtomicOverlayEntrances(page);
    await assertAtomicOverlayExits(page);
    await assertFlipAndReducedMotion(page);
    successArgs = [`UI_MOTION_TEST_PASS (${modules.length} root pages)`];
  } catch (error) {
    primaryError = error; primaryFailed = true;
    throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics,
      error: primaryError, failed: primaryFailed, close: [() => app ? closeTestApplication(app) : undefined],
      cleanup: () => { removeDir(testUserData); removeDir(testChromeUserData); }
    });
    if (successArgs) console.log(...successArgs);
  }
})().catch((error) => {
  console.error(`UI_MOTION_TEST_FAIL: ${error?.stack || error?.message || error}`);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exit(1);
});
