import "./styles.css";

type StageKey = "desktop" | "mobile" | "cloud";

interface StageContent {
  desktopImage: string;
  desktopAlt: string;
  desktopTitle: string;
  phoneImage: string;
  phoneAlt: string;
  phoneTitle: string;
  description: string;
}

interface ReleasePayload {
  ok: boolean;
  available: boolean;
  status: "available" | "coming-soon" | "unavailable";
  message?: string;
  release?: {
    version: string;
    fileSize: number;
    publishedAt: string;
    notes: string;
    downloadUrl: string;
    windowsCodeSigned: boolean;
  };
}

const stageContent: Record<StageKey, StageContent> = {
  desktop: {
    desktopImage: "/media/order-money.png",
    desktopAlt: "真实的订单创建与收款桌面页面",
    desktopTitle: "订单创建与收款",
    phoneImage: "/media/mobile-catalog.png",
    phoneAlt: "真实的移动端商品选购页面",
    phoneTitle: "移动下单",
    description: "从添加订单到确认收款，桌面端集中处理库存、欠款和佣金。"
  },
  mobile: {
    desktopImage: "/media/order-money.png",
    desktopAlt: "桌面端统一处理移动订单的订单创建与收款页面",
    desktopTitle: "桌面统一处理",
    phoneImage: "/media/mobile-orders.png",
    phoneAlt: "真实的移动端订单查询页面",
    phoneTitle: "移动订单",
    description: "销售代表和客户在手机端选品、下单与查单，订单回到桌面继续收款。"
  },
  cloud: {
    desktopImage: "/media/commission-stats.png",
    desktopAlt: "真实的本地客户佣金统计页面",
    desktopTitle: "本地业务数据",
    phoneImage: "/media/mobile-catalog.png",
    phoneAlt: "读取桌面商品与库存的移动端选购页面",
    phoneTitle: "局域网协同",
    description: "经营数据以本机 SQLite 为准，云端只负责授权、加密备份和版本分发。"
  }
};

const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function queryRequired<T extends Element>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Missing required site element: ${selector}`);
  return node;
}

function setupStageTabs() {
  const tabs = [...document.querySelectorAll<HTMLButtonElement>("[data-stage-tab]")];
  const panel = queryRequired<HTMLElement>("#stage-panel");
  const desktopImage = queryRequired<HTMLImageElement>("#stage-desktop-image");
  const desktopTitle = queryRequired<HTMLElement>("#stage-window-title");
  const phoneImage = queryRequired<HTMLImageElement>("#stage-phone-image");
  const phoneTitle = queryRequired<HTMLElement>("#stage-phone-title");
  const description = queryRequired<HTMLElement>("#stage-description");
  let changeTimer = 0;

  const selectTab = (tab: HTMLButtonElement, focus = false) => {
    const key = tab.dataset.stageTab as StageKey;
    const content = stageContent[key];
    if (!content || tab.getAttribute("aria-selected") === "true") {
      if (focus) tab.focus();
      return;
    }

    tabs.forEach((item) => {
      const selected = item === tab;
      item.setAttribute("aria-selected", String(selected));
      item.tabIndex = selected ? 0 : -1;
    });
    panel.classList.add("is-changing");
    window.clearTimeout(changeTimer);
    changeTimer = window.setTimeout(() => {
      desktopImage.src = content.desktopImage;
      desktopImage.alt = content.desktopAlt;
      desktopTitle.textContent = content.desktopTitle;
      phoneImage.src = content.phoneImage;
      phoneImage.alt = content.phoneAlt;
      phoneTitle.textContent = content.phoneTitle;
      description.textContent = content.description;
      panel.dataset.stage = key;
      requestAnimationFrame(() => panel.classList.remove("is-changing"));
    }, prefersReducedMotion.matches ? 0 : 140);
    if (focus) tab.focus();
  };

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => selectTab(tab));
    tab.addEventListener("keydown", (event) => {
      let nextIndex = index;
      if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = tabs.length - 1;
      else return;
      event.preventDefault();
      selectTab(tabs[nextIndex], true);
    });
  });
}

function setupMobileNavigation() {
  const button = queryRequired<HTMLButtonElement>("[data-menu-button]");
  const nav = queryRequired<HTMLElement>("[data-nav]");

  const setOpen = (open: boolean) => {
    nav.classList.toggle("is-open", open);
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", open ? "关闭导航" : "打开导航");
    document.documentElement.classList.toggle("menu-open", open);
  };

  button.addEventListener("click", () => setOpen(button.getAttribute("aria-expanded") !== "true"));
  nav.addEventListener("click", (event) => {
    if ((event.target as Element).closest("a")) setOpen(false);
  });
  document.addEventListener("click", (event) => {
    if (button.getAttribute("aria-expanded") !== "true") return;
    const target = event.target as Node;
    if (!button.contains(target) && !nav.contains(target)) setOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || button.getAttribute("aria-expanded") !== "true") return;
    setOpen(false);
    button.focus();
  });
  window.matchMedia("(min-width: 901px)").addEventListener("change", (event) => {
    if (event.matches) setOpen(false);
  });
}

function setupRevealAnimations() {
  const revealNodes = [...document.querySelectorAll<HTMLElement>("[data-reveal], [data-workflow]")];
  if (prefersReducedMotion.matches || !("IntersectionObserver" in window)) {
    revealNodes.forEach((node) => node.classList.add("is-visible"));
    return;
  }

  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      (entry.target as HTMLElement).classList.add("is-visible");
      observer.unobserve(entry.target);
    });
  }, { rootMargin: "0px 0px -9%", threshold: 0.12 });
  revealNodes.forEach((node) => observer.observe(node));
}

function setupActiveNavigation() {
  const links = [...document.querySelectorAll<HTMLAnchorElement>(".site-nav a")];
  const sections = links
    .map((link) => document.querySelector<HTMLElement>(link.hash))
    .filter((section): section is HTMLElement => Boolean(section));
  if (!("IntersectionObserver" in window)) return;

  const visible = new Map<string, number>();
  const update = () => {
    const active = [...visible.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
    links.forEach((link) => {
      if (link.hash === active) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    });
  };
  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      const id = `#${(entry.target as HTMLElement).id}`;
      if (entry.isIntersecting) visible.set(id, entry.intersectionRatio);
      else visible.delete(id);
    });
    update();
  }, { rootMargin: "-20% 0px -60%", threshold: [0, 0.2, 0.5, 0.8] });
  sections.forEach((section) => observer.observe(section));
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** index);
  return `${value >= 100 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
}

function setupReleaseStatus() {
  const panel = queryRequired<HTMLElement>("[data-release-panel]");
  const status = queryRequired<HTMLElement>("[data-release-status]");
  const version = queryRequired<HTMLElement>("[data-release-version]");
  const size = queryRequired<HTMLElement>("[data-release-size]");
  const date = queryRequired<HTMLElement>("[data-release-date]");
  const notes = queryRequired<HTMLElement>("[data-release-notes]");
  const trust = queryRequired<HTMLElement>("[data-release-trust]");
  const retry = queryRequired<HTMLButtonElement>("[data-release-retry]");
  const downloadLinks = [...document.querySelectorAll<HTMLAnchorElement>("[data-download-link]")];
  let requestId = 0;

  const setDownloadsAvailable = (available: boolean, loading = false) => {
    downloadLinks.forEach((link) => {
      link.setAttribute("aria-disabled", String(!available));
      link.tabIndex = available ? 0 : -1;
      link.textContent = loading
        ? "查询中…"
        : available ? (link.dataset.labelReady || "下载") : (link.dataset.labelWaiting || "即将开放");
    });
  };

  const setLoading = () => {
    panel.dataset.state = "loading";
    panel.setAttribute("aria-busy", "true");
    status.textContent = "正在查询最新稳定版本…";
    version.textContent = "查询中";
    size.textContent = "—";
    date.textContent = "—";
    notes.textContent = "版本信息将从 Cloudflare 发布服务实时读取。";
    trust.textContent = "正在确认 Windows 发布者状态…";
    retry.hidden = true;
    setDownloadsAvailable(false, true);
  };

  const setComingSoon = () => {
    panel.dataset.state = "coming-soon";
    panel.setAttribute("aria-busy", "false");
    status.textContent = "稳定版本即将开放";
    version.textContent = "尚未发布";
    size.textContent = "—";
    date.textContent = "—";
    notes.textContent = "当前没有已登记的 stable Windows x64 安装包，官网不会自动提供测试版本。";
    trust.textContent = "下载开放后将明确显示安装包签名状态。";
    retry.hidden = true;
    setDownloadsAvailable(false);
  };

  const setUnavailable = (message = "暂时无法获取版本信息，请稍后重试。") => {
    panel.dataset.state = "unavailable";
    panel.setAttribute("aria-busy", "false");
    status.textContent = "版本服务暂时不可用";
    version.textContent = "获取失败";
    size.textContent = "—";
    date.textContent = "—";
    notes.textContent = message;
    trust.textContent = "暂时无法确认安装包签名状态。";
    retry.hidden = false;
    setDownloadsAvailable(false);
  };

  const setAvailable = (payload: NonNullable<ReleasePayload["release"]>) => {
    panel.dataset.state = "available";
    panel.setAttribute("aria-busy", "false");
    status.textContent = payload.windowsCodeSigned
      ? "最新稳定版本可以下载"
      : "最新稳定版本可以下载（未签名）";
    version.textContent = `v${payload.version}`;
    size.textContent = formatBytes(payload.fileSize);
    date.textContent = formatDate(payload.publishedAt);
    notes.textContent = payload.notes || "此版本已通过稳定发布流程登记。";
    trust.textContent = payload.windowsCodeSigned
      ? "此安装包具有有效的 Windows 可信代码签名。"
      : "此安装包未使用 Windows 可信代码签名。首次安装可能显示“未知发布者”，请确认下载域名为 falleaf.cc.cd 后再继续。";
    retry.hidden = true;
    downloadLinks.forEach((link) => {
      link.dataset.labelReady = payload.windowsCodeSigned
        ? (link.dataset.labelSigned || "下载 Windows 版")
        : (link.dataset.labelUnsigned || "下载 Windows 未签名版");
    });
    setDownloadsAvailable(true);
  };

  const load = async () => {
    const currentRequest = ++requestId;
    setLoading();
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch("/api/releases/latest", {
        headers: { accept: "application/json" },
        signal: controller.signal
      });
      const payload = await response.json() as ReleasePayload;
      if (currentRequest !== requestId) return;
      if (!response.ok || payload.ok !== true) throw new Error(payload.message || "版本服务返回异常。");
      if (!payload.available || payload.status === "coming-soon") setComingSoon();
      else if (payload.release) setAvailable(payload.release);
      else throw new Error("版本信息不完整，请稍后重试。");
    } catch (error) {
      if (currentRequest !== requestId) return;
      const message = error instanceof DOMException && error.name === "AbortError"
        ? "版本查询超时，请检查网络后重试。"
        : error instanceof Error ? error.message : undefined;
      setUnavailable(message);
    } finally {
      window.clearTimeout(timeout);
    }
  };

  downloadLinks.forEach((link) => {
    link.addEventListener("click", (event) => {
      if (link.getAttribute("aria-disabled") === "true") event.preventDefault();
    });
  });
  retry.addEventListener("click", load);
  void load();
}

function setupFaq() {
  document.querySelectorAll<HTMLDetailsElement>(".faq-list details").forEach((details) => {
    const summary = details.querySelector<HTMLElement>("summary");
    const answer = details.querySelector<HTMLElement>(".faq-answer");
    if (!summary || !answer) return;
    summary.addEventListener("click", (event) => {
      if (prefersReducedMotion.matches || typeof answer.animate !== "function") return;
      event.preventDefault();
      answer.getAnimations().forEach((animation) => animation.cancel());
      if (details.open) {
        const animation = answer.animate([
          { height: `${answer.scrollHeight}px`, opacity: 1 },
          { height: "0px", opacity: 0 }
        ], { duration: 150, easing: "ease-in" });
        animation.finished.then(() => {
          details.open = false;
          answer.style.removeProperty("height");
          answer.style.removeProperty("opacity");
        }).catch(() => {});
      } else {
        details.open = true;
        answer.animate([
          { height: "0px", opacity: 0 },
          { height: `${answer.scrollHeight}px`, opacity: 1 }
        ], { duration: 190, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
      }
    });
  });
}

function setupCurrentYear() {
  document.querySelectorAll<HTMLElement>("[data-current-year]").forEach((node) => {
    node.textContent = String(new Date().getFullYear());
  });
}

setupStageTabs();
setupMobileNavigation();
setupRevealAnimations();
setupActiveNavigation();
setupReleaseStatus();
setupFaq();
setupCurrentYear();
