(function () {
  const app = document.getElementById("app");
  const storageNamespace = "businessManager";
  const migrateStorage = (storage) => {
    if (!storage) return;
    const markers = ["MobileSession", "MobileLocale", "MobileCart:"];
    const keys = Array.from({ length: storage.length }, (_value, index) => storage.key(index)).filter(Boolean);
    for (const key of keys) {
      if (key.startsWith(storageNamespace)) continue;
      const marker = markers.find((candidate) => key.includes(candidate));
      if (!marker) continue;
      const targetKey = `${storageNamespace}${key.slice(key.indexOf(marker))}`;
      if (storage.getItem(targetKey) === null) storage.setItem(targetKey, storage.getItem(key));
      storage.removeItem(key);
    }
  };
  migrateStorage(window.localStorage);
  migrateStorage(window.sessionStorage);
  const storageKey = "businessManagerMobileSession";
  const cartKeyPrefix = "businessManagerMobileCart:";
  const submissionKeyPrefix = "businessManagerMobileSubmission:";
  let sessionEpoch = 0;
  const activeRequests = new Set();
  const localeKey = "businessManagerMobileLocale";
  let landscapeLayout = window.innerWidth >= 568 && window.innerWidth > window.innerHeight;
  let wideLayout = landscapeLayout && window.innerWidth >= 1180;
  let layoutWidth = window.innerWidth;
  let orientationKey = String(screen.orientation?.angle ?? window.orientation ?? "");
  const paneScrollPositions = new Map();
  let pendingPaneTransfer = null;
  const isLandscape = () => landscapeLayout;
  document.documentElement.dataset.mobileLayout = landscapeLayout ? "landscape" : "portrait";

  function pad2(value) {
    return String(value).padStart(2, "0");
  }

  function createClientOrderId() {
    const cryptoApi = window.crypto || window.msCrypto;
    if (cryptoApi?.randomUUID) return `mob-${cryptoApi.randomUUID()}`;
    if (cryptoApi?.getRandomValues) {
      const bytes = new Uint32Array(4);
      cryptoApi.getRandomValues(bytes);
      return `mob-${Date.now()}-${Array.from(bytes, (value) => value.toString(16).padStart(8, "0")).join("")}`;
    }
    return `mob-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function todayDate() {
    const date = new Date();
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    return date.toISOString().slice(0, 10);
  }

  function currentMonth() {
    return todayDate().slice(0, 7);
  }

  const orderPageSize = 30;
  const catalogPageSize = 30;
  const customerPageSize = 30;
  const commissionPageSize = 30;
  const DEFAULT_CURRENCY = Object.freeze({ code: "NGN", symbol: "₦", name: "奈拉", moneyStep: 100 });
  const CURRENCY_SYMBOL_CODES = Object.freeze({
    "₦": "NGN", Naira: "NGN", NGN: "NGN", "$": "USD", USD: "USD", "¥": "CNY", CNY: "CNY",
    "€": "EUR", EUR: "EUR", "£": "GBP", GBP: "GBP", "CFA": "XOF", XOF: "XOF", GHS: "GHS",
    ZAR: "ZAR", KSh: "KES", KES: "KES", AED: "AED", SAR: "SAR", INR: "INR", KRW: "KRW",
    TRY: "TRY", THB: "THB", PHP: "PHP", IDR: "IDR", MYR: "MYR", VND: "VND", BRL: "BRL",
    AUD: "AUD", CAD: "CAD"
  });

  const state = {
    binding: null, bindingVerified: false, identityIssue: "", legacyCache: null,
    productView: localStorage.getItem("businessManagerMobileProductView") === "cards" ? "cards" : "list",
    categoryFlyoutPath: [],
    token: "",
    actor: null,
    view: "catalog",
    catalog: { categories: [], goods: [], goodsMeta: [], customers: [], settings: {} },
    customers: [],
    customerSummary: { total: 0, arrearsAmount: 0 },
    customerPage: 1,
    customerPageSize,
    customerTotal: 0,
    customerPageCount: 1,
    customerHasMore: false,
    customerServerPaged: false,
    customerListLoading: false,
    customerSegment: "all",
    customerSort: "name",
    customerInfoExpanded: false,
    customerOrders: { customerId: 0, rows: [], page: 1, total: 0, pageCount: 1, segment: 'all', loading: false, error: '' },
    customerPickerCustomers: [],
    customerPickerPage: 1,
    customerPickerTotal: 0,
    customerPickerPageCount: 1,
    customerPickerHasMore: false,
    customerPickerLoading: false,
    orders: [],
    returns: [],
    cart: [],
    cartQuantityDrafts: {},
    selectedCustomer: "", selectedCustomerId: 0, selectedCustomerInvalid: false,
    selectedCategoryId: 0,
    categoryDraftId: 0,
    expandedCategoryIds: [],
    categorySheetOpen: false,
    customerPickerOpen: false,
    cartDrawerOpen: false,
    commissionSelection: "",
    customerPickerFilter: "",
    selectedColor: "",
    catalogFilter: "",
    catalogPage: 1,
    catalogPageSize,
    catalogTotal: 0,
    catalogPageCount: 1,
    catalogHasMore: false,
    catalogListLoading: false,
    catalogServerPaged: false,
    catalogColors: [],
    orderFilter: "",
    orderStart: "",
    orderEnd: "",
    orderPage: 1,
    orderPageSize,
    orderTotal: 0,
    orderPageCount: 1,
    orderHasMore: false,
    orderServerPaged: false,
    orderListLoading: false,
    orderDetail: null,
    datePicker: null,
    orderShareLoading: false,
    sharePreview: null,
    commissionMonth: currentMonth(),
    commissionData: null,
    commissionPage: 1,
    commissionPageSize,
    commissionTotal: 0,
    commissionPageCount: 1,
    commissionHasMore: false,
    commissionLoading: false,
    customerFilter: "",
    selectedCustomerDetail: "",
    selectedCustomerDetailId: 0,
    selectedCustomerRecord: null,
    loginType: "customer",
    loginQuery: "",
    loginSuggestions: [],
    publicConfig: { companyName: "", brandText: "", currency: DEFAULT_CURRENCY },
    locale: localStorage.getItem(localeKey) === "en" ? "en" : "zh",
    confirm: null,
    loading: false,
    message: "",
    errorKey: "",
    error: ""
  };
  const identityDefaults = JSON.parse(JSON.stringify(state));
  let pendingSubmission = null;
  let catalogRequestVersion = 0;
  const companyGoodsCaches = new Map();
  const mobilePageWindows = new Map();
  const MOBILE_WINDOW_PAGES = 5, MOBILE_WINDOW_BYTES = 8 * 1024 ** 2;
  const MOBILE_GOODS_CACHE_ROWS = 512, MOBILE_GOODS_CACHE_BYTES = 4 * 1024 ** 2;
  function companyGoodsCache() {
    const key = sessionEpoch + ':' + sessionKey();
    if (!companyGoodsCaches.has(key)) { companyGoodsCaches.clear(); companyGoodsCaches.set(key, new Map()); }
    return companyGoodsCaches.get(key);
  }

  function mobileCacheBytes(value, maximum = Infinity) {
    const pending = [value], seen = new Set(); let bytes = 0;
    while (pending.length && bytes <= maximum) {
      const row = pending.pop();
      if (typeof row === 'string') bytes += 16 + row.length * 2;
      else if (!row || typeof row !== 'object') bytes += 8;
      else if (!seen.has(row)) {
        seen.add(row);
        if (Array.isArray(row)) { bytes += 32 + row.length * 8; if (bytes <= maximum) for (const child of row) pending.push(child); }
        else { const keys = Object.keys(row); bytes += 48 + keys.length * 16; if (bytes <= maximum) for (const key of keys) { bytes += key.length * 2; pending.push(row[key]); } }
      }
    }
    return bytes;
  }

  function mobileWindowPage(kind, { append = false, previous = false } = {}) {
    const window = mobilePageWindows.get(kind);
    return previous ? Math.max(1, (window?.first || 1) - 1) : append ? (window?.last || 0) + 1 : 1;
  }

  function updateMobilePageWindow(kind, rows, result, mode, signature) {
    const page = Number(result.page || 1), pageSize = Number(result.pageSize || 30), total = Number(result.total || 0);
    const identity = sessionEpoch + ':' + sessionKey() + ':' + signature;
    let window = mobilePageWindows.get(kind);
    if (!window || (!mode.append && !mode.previous) || window.identity !== identity || window.total !== total || window.pageSize !== pageSize
        || page < window.first - 1 || page > window.last + 1) window = { identity, pages: new Map(), first: page, last: page, pageSize, total };
    const bytes = mobileCacheBytes(rows, MOBILE_WINDOW_BYTES);
    if (bytes > MOBILE_WINDOW_BYTES) throw new Error(localLabel('当前页记录过大，请缩小筛选范围后查看详情。', 'This page is too large. Narrow the filters and open individual details.'));
    window.pages.set(page, { rows, bytes });
    let size = [...window.pages.values()].reduce((sum, value) => sum + value.bytes, 0);
    while (window.pages.size > MOBILE_WINDOW_PAGES || size > MOBILE_WINDOW_BYTES) {
      const keys = [...window.pages.keys()].sort((a, b) => a - b);
      const remove = mode.previous ? keys.at(-1) : keys[0];
      size -= window.pages.get(remove).bytes; window.pages.delete(remove);
    }
    const pages = [...window.pages.keys()].sort((a, b) => a - b);
    window.first = pages[0]; window.last = pages.at(-1); window.bytes = size;
    window.pageCount = Math.max(1, Number(result.pageCount || Math.ceil(total / pageSize)));
    mobilePageWindows.set(kind, window);
    return { rows: pages.flatMap(key => window.pages.get(key).rows), first: window.first, last: window.last, total,
      pageCount: window.pageCount, hasMore: window.last < window.pageCount };
  }

  function mobileWindowPrevious(kind, id, busy, temporal = false) {
    const window = mobilePageWindows.get(kind);
    if (!window) return '';
    const showRange = kind !== "catalog" && kind !== "commission";
    const range = showRange ? `<div class="catalog-count">${escapeHtml(localLabel(`第 ${window.first}–${window.last} 页 / 共 ${window.pageCount} 页`, `Pages ${window.first}–${window.last} of ${window.pageCount}`))}</div>` : "";
    const previous = window.first > 1
      ? `<button class="secondary-action mobile-load-more" id="${id}" type="button" ${busy ? 'disabled' : ''}>${escapeHtml(temporal ? localLabel('较新记录', 'Newer records') : localLabel('上一页', 'Previous page'))}</button>` : '';
    if (!range && !previous) return "";
    return `<div class="mobile-window-navigation" data-window-kind="${kind}" data-first-page="${window.first}" data-last-page="${window.last}" data-page-count="${window.pageCount}">${range}${previous}</div>`;
  }

  function mobileWindowNextLabel(kind, fallback, temporal = false) {
    if ((mobilePageWindows.get(kind)?.first || 1) === 1) return fallback;
    return temporal ? localLabel('较早记录', 'Older records') : localLabel('下一页', 'Next page');
  }

  function bindMobileWindowPrevious(root, id, busy, load, paint) {
    const button = root.querySelector('#' + id);
    if (!button) return;
    button.onclick = async () => {
      if (busy()) return;
      try { const applied = await mobilePagingFeedback(button, () => load({ previous: true })); if (applied !== false) paint?.(); }
      catch (error) { if (!error.stale) { setError(error); render(); } }
    };
  }

  async function mobilePagingFeedback(button, action) {
    button.disabled = true; button.setAttribute('aria-busy', 'true');
    try { return await action(); }
    finally { if (button.isConnected) { button.disabled = false; button.removeAttribute('aria-busy'); } }
  }

  function resetIdentityState() {
    sessionEpoch += 1;
    companyGoodsCaches.clear(); mobilePageWindows.clear();
    for (const controller of activeRequests) controller.abort();
    activeRequests.clear();
    for (const key of Object.keys(mobileRequestIds)) nextMobileRequestId(key);
    historyRestoreRequestId += 1;
    restoringMobileHistory = false;
    loginSuggestRequestId += 1;
    disposeSharePreview();
    paneScrollPositions.clear();
    pendingSubmission = null;
    const preferences = { locale: state.locale, publicConfig: state.publicConfig, loginType: state.loginType, loginQuery: state.loginQuery, binding: state.binding, bindingVerified: state.bindingVerified, identityIssue: state.identityIssue, productView: state.productView };
    Object.assign(state, JSON.parse(JSON.stringify(identityDefaults)), preferences);
  }

  const mobileRequestIds = {
    catalogGoods: 0,
    customers: 0,
    customerPicker: 0,
    orders: 0,
    returns: 0,
    commission: 0
  };

  function nextMobileRequestId(key) {
    mobileRequestIds[key] = Number(mobileRequestIds[key] || 0) + 1;
    return mobileRequestIds[key];
  }

  function isLatestMobileRequest(key, requestId) {
    return Number(mobileRequestIds[key] || 0) === Number(requestId || 0);
  }

  const icons = {
    catalog: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M6 8h12l-1 12H7L6 8Z\"></path><path d=\"M9 8a3 3 0 0 1 6 0\"></path></svg>",
    cart: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M4 5h2l2.1 10.4a2 2 0 0 0 2 1.6h6.8a2 2 0 0 0 1.9-1.4L20 9H7\"></path><circle cx=\"10\" cy=\"20\" r=\"1.5\"></circle><circle cx=\"17\" cy=\"20\" r=\"1.5\"></circle></svg>",
    orders: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M8 4h8l1 2h2v14H5V6h2l1-2Z\"></path><path d=\"M9 11h6\"></path><path d=\"M9 15h6\"></path></svg>",
    commission: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 3a9 9 0 1 0 9 9\"></path><path d=\"M12 7v10\"></path><path d=\"M15 9.5c-.7-.6-1.6-.9-2.8-.9-1.7 0-2.7.8-2.7 2 0 1.3 1.2 1.8 2.7 2.1 1.6.4 2.8.8 2.8 2.1s-1.1 2-2.8 2c-1.3 0-2.4-.4-3.2-1.1\"></path><path d=\"M17 3h4v4\"></path><path d=\"M21 3l-6 6\"></path></svg>",
    customers: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\"></path><circle cx=\"9\" cy=\"7\" r=\"4\"></circle><path d=\"M22 21v-2a4 4 0 0 0-3-3.87\"></path><path d=\"M16 3.13a4 4 0 0 1 0 7.75\"></path></svg>",
    me: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"8\" r=\"4\"></circle><path d=\"M4 21a8 8 0 0 1 16 0\"></path></svg>",
    search: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"11\" cy=\"11\" r=\"7\"></circle><path d=\"m16 16 4 4\"></path></svg>",
    refresh: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M20 12a8 8 0 1 1-2.3-5.7\"></path><path d=\"M20 4v6h-6\"></path></svg>",
    plus: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 5v14\"></path><path d=\"M5 12h14\"></path></svg>",
    minus: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 12h14\"></path></svg>",
    close: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M6 6l12 12\"></path><path d=\"M18 6 6 18\"></path></svg>",
    share: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7\"></path><path d=\"M12 16V4\"></path><path d=\"m7 9 5-5 5 5\"></path></svg>",
    download: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 3v12\"></path><path d=\"m7 10 5 5 5-5\"></path><path d=\"M5 21h14\"></path></svg>",
    copy: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"8\" y=\"8\" width=\"12\" height=\"12\" rx=\"2\"></rect><path d=\"M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2\"></path></svg>",
    chevron: "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"m9 18 6-6-6-6\"></path></svg>"
  };

  let loginSuggestRequestId = 0;
  let messageTimer = 0;
  let searchRefreshTimer = 0;
  let lastRenderedView = "";
  let lastRenderedLayer = "";
  let lastRenderedDepth = "";
  let mobileSummaryMotion = null;
  let mobileSummaryNode = null;
  let loginHasRendered = false;
  let pendingCartBadgeMotion = false;
  let pendingCartLineMotionId = "";
  let mobileHistoryReady = false;
  let restoringMobileHistory = false;
  let historyRestoreRequestId = 0;
  let mobileViewDirection = 1;
  let mobileViewMotionVersion = 0;
  let mobileRenderGeneration = 0;

  const dictionaries = {
    zh: {
      allCategories: "全部分类", chosenGoods: "已选商品", openChosen: "查看已选", closePanel: "关闭",
      back: "返回流水",
      checkoutSummary: "订单摘要", goodsKinds: "商品规格数",
      selectOrderHint: "选择左侧订单查看明细", selectCustomerHint: "选择左侧客户查看账户",
      selectCommissionHint: "选择流水查看详情", commissionEntries: "佣金流水", accountTools: "常用功能",
      catalogWorkspace: "选购商品", categorySelection: "商品分类", clearCategory: "清除分类",
      appTitle: "移动下单",
      appSubtitle: "同一 Wi-Fi 下浏览器快速下单",
      zh: "中文",
      en: "English",
      language: "语言",
      customerLogin: "客户登录",
      salesLogin: "业务员登录",
      userLogin: "用户登录",
      accountName: "账号名称",
      customerPlaceholder: "输入客户名",
      salesPlaceholder: "输入销售名字",
      userPlaceholder: "输入系统用户名",
      password: "密码",
      passwordPlaceholder: "默认密码 123456",
      login: "登录",
      loggingIn: "登录中...",
      navCatalog: "选购",
      navCart: "购物车",
      navCustomers: "客户",
      navOrders: "订单",
      navCommission: "佣金",
      navMe: "我的",
      searchCatalog: "搜索商品、尺寸、颜色",
      chooseCategory: "选择商品分类",
      refresh: "刷新",
      all: "全部",
      itemsCount: "{count} 个商品",
      emptyGoods: "暂无商品",
      uncategorized: "未分类",
      color: "颜色",
      size: "尺寸",
      price: "原价",
      discount: "折扣",
      discountPrice: "折后价",
      stock: "库存",
      outOfStock: "无货",
      addToCart: "加入购物车",
      addedToCart: "已加入购物车。",
      productRefreshed: "商品已刷新。",
      orderRefreshed: "订单已刷新。",
      customerRefreshed: "客户数据已刷新。",
      commissionRefreshed: "佣金数据已刷新。",
      cancel: "取消",
      confirm: "确认",
      gotIt: "我知道了",
      productTree: "商品树",
      orderCustomer: "下单客户",
      customerPickerTitle: "选择客户",
      customerPickerSearch: "搜索客户名或电话",
      customerPickerEmpty: "暂无客户",
      customerPickerPlaceholder: "请选择客户",
      cartEmpty: "购物车为空",
      totalQty: "总数量",
      totalAmount: "总金额",
      submitOrder: "提交订单",
      submissionPending: "订单结果待确认，请点击确认结果；系统会沿用原提交编号，不会重复下单。",
      submissionDeleted: "原提交已经确认，但订单后来被删除。购物车已保留，请核对后再重新下单。",
      confirmSubmission: "确认提交结果",
      mobileUpgradeRequired: "移动页面已升级，请刷新页面后再提交订单。",
      submitting: "提交中...",
      unavailableLine: "无货/下架",
      remove: "删除",
      decrease: "减少",
      increase: "增加",
      orderSearch: "搜索订单号或客户",
      orderNoSearch: "搜索订单号",
      customerSearch: "搜索客户名或电话",
      noCustomers: "暂无客户",
      backToCustomers: "返回客户列表",
      customerDetail: "客户详情",
      orderForCustomer: "为此客户下单",
      recentOrders: "最近订单",
      lastOrder: "最近订单",
      lastOrderDate: "最近下单",
      customerArrears: "当前欠款",
      currentTotalArrears: "当前总欠款",
      unreturnedSamples: "未归还样品",
      unreturnedSampleQuantity: "未归还样品数量",
      sampleQuantityText: "{count} 件",
      customerOrders: "订单数",
      contactInfo: "联系方式",
      address: "地址",
      salesCommission: "销售佣金",
      customerSummary: "客户概况",
      noOrders: "暂无订单",
      loadMoreOrders: "加载更多订单",
      loadMoreGoods: "加载更多商品",
      loadMoreCustomers: "加载更多客户",
      loadMoreCommission: "加载更多佣金明细",
      detail: "详情",
      delete: "删除",
      buyAgain: "再次购买",
      orderTime: "下单时间",
      orderStatus: "状态",
      itemCount: "商品数量",
      salesRep: "销售代表",
      orderAmount: "订单金额",
      pricingSubtotal: "行价小计",
      pricingDiscount: "本单优惠分摊",
      pricingNet: "净成交额",
      payableAmount: "应付金额",
      paidAmount: "已付金额",
      arrearsAmount: "欠款金额",
      backToOrders: "返回订单列表",
      shareOrderImage: "分享订单图片",
      sharingOrderImage: "正在生成图片...",
      shareImageFallbackTitle: "订单图片",
      saveImage: "保存图片",
      copyShareText: "复制订单文字",
      shareTextCopied: "订单文字已复制，请保存图片后一起发送。",
      shareTextCopyFailed: "复制失败，请长按文字框手动复制。",
      whatsappText: "WhatsApp 文字",
      closeSharePreview: "关闭",
      shareUnavailable: "当前浏览器不能直接分享图片，可先保存图片后发送。",
      shareInsecureContext: "当前手机链接是局域网 HTTP，浏览器会禁止网页拉起系统分享。请保存图片并复制订单文字后发送。",
      shareNotSupported: "当前浏览器不支持系统分享，请保存图片后发送。",
      shareFileUnsupported: "当前浏览器不支持直接分享图片，请保存图片后发送。",
      shareTextOnly: "当前浏览器不支持图片直分享，已尝试拉起文字分享；图片请保存后发送。",
      shareLaunchFailed: "系统分享未能启动，请保存图片后发送。",
      shareImageHint: "请保存图片，并复制订单文字后手动发送到微信或 WhatsApp。",
      shareImageFailed: "订单图片生成失败，请重试。",
      orderItems: "商品明细",
      customer: "客户",
      noCommission: "暂无佣金记录",
      salesAmount: "销售额",
      commissionBase: "计佣基数",
      earnedCommission: "已赚取佣金",
      commissionEarnedCount: "有效佣金 {count} 笔",
      commissionZeroCount: "无佣金 {count} 笔",
      instantDeduction: "当单抵扣",
      walletCredit: "账户充值",
      deferredPayable: "月末待付",
      offlinePaid: "线下支付",
      availableBalance: "可用余额",
      recoveryBalance: "待追偿",
      monthlyProgress: "月累计进度",
      nextTierGap: "距下一档",
      allTiersReached: "已达到最高档",
      eventType: "事件类型",
      balanceChange: "余额变动",
      recoveryChange: "追偿变动",
      returnNo: "退货单号",
      currency: "币种",
      calculatedAmount: "应计金额",
      commission: "佣金",
      rate: "比例",
      productBased: "按商品",
      settled: "是否结算",
      settlementMode: "结算方式",
      no: "否",
      unsettled: "未结算",
      effectiveCommission: "有效佣金",
      pendingPayment: "待付款",
      time: "时间",
      orderNo: "订单编号",
      paymentAmount: "付款金额",
      paymentMethods: "付款方式",
      label: "标签",
      role: "角色",
      username: "用户名",
      customers: "客户",
      customersCount: "{count} 位客户",
      version: "版本",
      phone: "电话",
      commissionBalance: "佣金余额",
      signOut: "退出登录",
      roleCustomer: "客户",
      roleSalesRep: "业务员",
      roleUser: "系统用户",
      permissions: "权限",
      submitConfirmTitle: "确认提交订单",
      submitConfirmMessage: "将提交 {count} 件商品，金额 {amount}。提交后会进入电脑端订单收款列表。",
      deleteConfirmTitle: "确认删除订单",
      deleteConfirmMessage: "确定删除订单 {orderNo} 吗？删除后会恢复库存，且不能撤销。",
      removeConfirmTitle: "确认删除商品",
      removeConfirmMessage: "从购物车删除「{name}」吗？",
      buyAgainConfirmTitle: "再次购买",
      buyAgainConfirmMessage: "把订单 {orderNo} 的商品加入购物车？会按当前库存自动调整数量。",
      logoutConfirmTitle: "确认退出登录",
      logoutConfirmMessage: "确定退出当前账号吗？",
      customerReminderTitle: "客户提醒",
      arrearsReminderTitle: "欠款提醒",
      arrearsReminderMessage: "您当前总欠款为 {amount}，请及时处理。",
      sampleReminderMessage: "您当前有 {count} 件样品未归还，请及时处理。",
      orderSubmitted: "订单提交成功，已进入电脑端收款列表。",
      orderDuplicate: "订单已提交过，已为你打开订单列表。",
      deleteSuccess: "订单已删除，库存已恢复。",
      buyAgainAdded: "已加入购物车：{count} 件；不可购买：{unavailable} 行。",
      cartNoPurchasable: "购物车没有可提交商品。",
      cartInvalidQuantity: "商品数量必须为正整数。",
      invalidLogin: "账号或密码不正确，或该账号未启用移动端登录。",
      mobilePermissionDenied: "当前用户没有移动端下单权限。",
      loginExpired: "登录已失效，请重新登录。",
      requestFailed: "请求失败，请检查网络。",
      selectDate: "请选择日期",
      selectMonth: "请选择月份",
      startDate: "开始日期",
      endDate: "结束日期",
      datePickerTitle: "选择{field}",
      monthPickerTitle: "设置月份",
      prevMonth: "上个月",
      nextMonth: "下个月",
      prevYear: "上一年",
      nextYear: "下一年",
      today: "今天",
      thisMonth: "本月",
      clear: "清除",
      statusPending: "待付款",
      statusPaid: "已结清",
      statusCompleted: "已完成"
    },
    en: {
      allCategories: "All categories", chosenGoods: "Selected items", openChosen: "View selected", closePanel: "Close",
      back: "Back to entries",
      checkoutSummary: "Order summary", goodsKinds: "Product variants",
      selectOrderHint: "Select an order to view details", selectCustomerHint: "Select a customer to view their account",
      selectCommissionHint: "Select an entry to view details", commissionEntries: "Commission entries", accountTools: "Quick access",
      catalogWorkspace: "Browse products", categorySelection: "Categories", clearCategory: "Clear category",
      appTitle: "Mobile Order",
      appSubtitle: "Order fast in the same Wi-Fi network",
      zh: "中文",
      en: "English",
      language: "Language",
      customerLogin: "Customer Login",
      salesLogin: "Sales Login",
      userLogin: "User Login",
      accountName: "Account Name",
      customerPlaceholder: "Enter customer name",
      salesPlaceholder: "Enter sales name",
      userPlaceholder: "Enter system username",
      password: "Password",
      passwordPlaceholder: "Default password 123456",
      login: "Log In",
      loggingIn: "Logging in...",
      navCatalog: "Purchase",
      navCart: "Cart",
      navCustomers: "Customers",
      navOrders: "Orders",
      navCommission: "Commission",
      navMe: "Me",
      searchCatalog: "Search item, size, color",
      chooseCategory: "Choose category",
      refresh: "Refresh",
      all: "All",
      itemsCount: "{count} items",
      emptyGoods: "No items",
      uncategorized: "Uncategorized",
      color: "Color",
      size: "Size",
      price: "Price",
      discount: "Discount",
      discountPrice: "Sale Price",
      stock: "Stock",
      outOfStock: "Out of stock",
      addToCart: "Add to cart",
      addedToCart: "Added to cart.",
      productRefreshed: "Items refreshed.",
      orderRefreshed: "Orders refreshed.",
      customerRefreshed: "Customers refreshed.",
      commissionRefreshed: "Commission refreshed.",
      cancel: "Cancel",
      confirm: "Confirm",
      gotIt: "OK",
      productTree: "Product Tree",
      orderCustomer: "Order Customer",
      customerPickerTitle: "Select Customer",
      customerPickerSearch: "Search customer name or phone",
      customerPickerEmpty: "No customers",
      customerPickerPlaceholder: "Select customer",
      cartEmpty: "Cart is empty",
      totalQty: "Total Qty",
      totalAmount: "Total Amount",
      submitOrder: "Submit Order",
      submissionPending: "Order result is pending. Check the result to safely retry the same submission.",
      submissionDeleted: "The original submission was confirmed, but its order was later deleted. Your cart is kept for review before placing a new order.",
      confirmSubmission: "Check order result",
      mobileUpgradeRequired: "The mobile page has been upgraded. Reload it before submitting an order.",
      submitting: "Submitting...",
      unavailableLine: "No stock/off shelf",
      remove: "Remove",
      decrease: "Decrease",
      increase: "Increase",
      orderSearch: "Search order no. or customer",
      orderNoSearch: "Search order no.",
      customerSearch: "Search customer or phone",
      noCustomers: "No customers",
      backToCustomers: "Back to Customers",
      customerDetail: "Customer Detail",
      orderForCustomer: "Order for Customer",
      recentOrders: "Recent Orders",
      lastOrder: "Last Order",
      lastOrderDate: "Last Order Date",
      customerArrears: "Receivables",
      currentTotalArrears: "Current Total Owing",
      unreturnedSamples: "Unreturned Samples",
      unreturnedSampleQuantity: "Unreturned Samples",
      sampleQuantityText: "{count} pcs",
      customerOrders: "Orders",
      contactInfo: "Contact",
      address: "Address",
      salesCommission: "Sales Commission",
      customerSummary: "Customer Summary",
      noOrders: "No orders",
      loadMoreOrders: "Load more orders",
      loadMoreGoods: "Load more items",
      loadMoreCustomers: "Load more customers",
      loadMoreCommission: "Load more commission details",
      detail: "Detail",
      delete: "Delete",
      buyAgain: "Buy Again",
      orderTime: "Order Time",
      orderStatus: "Status",
      itemCount: "Items",
      salesRep: "Sales Representative",
      orderAmount: "Order Amount",
      pricingSubtotal: "Line subtotal",
      pricingDiscount: "Order discount share",
      pricingNet: "Net sale amount",
      payableAmount: "Payable Amount",
      paidAmount: "Paid Amount",
      arrearsAmount: "Amount Owing",
      backToOrders: "Back to Orders",
      shareOrderImage: "Share order image",
      sharingOrderImage: "Generating image...",
      shareImageFallbackTitle: "Order Image",
      saveImage: "Save Image",
      copyShareText: "Copy order text",
      shareTextCopied: "Order text copied. Save the image and send both together.",
      shareTextCopyFailed: "Copy failed. Press and hold the text box to copy manually.",
      whatsappText: "WhatsApp Text",
      closeSharePreview: "Close",
      shareUnavailable: "This browser cannot share the image directly. Save the image and send it manually.",
      shareInsecureContext: "This phone link uses LAN HTTP, so the browser blocks system sharing from this page. Save the image and copy the order text before sending.",
      shareNotSupported: "This browser does not support system sharing. Save the image and send it manually.",
      shareFileUnsupported: "This browser cannot share image files directly. Save the image and send it manually.",
      shareTextOnly: "This browser cannot share image files directly. Text sharing was opened; save the image and send it manually.",
      shareLaunchFailed: "System sharing could not be opened. Save the image and send it manually.",
      shareImageHint: "Save the image, copy the order text, then send both manually in WeChat or WhatsApp.",
      shareImageFailed: "Order image generation failed. Please try again.",
      orderItems: "Order Items",
      customer: "Customer",
      noCommission: "No commission records",
      salesAmount: "Sales amount",
      commissionBase: "Commission base",
      earnedCommission: "Earned commission",
      commissionEarnedCount: "Earned commissions: {count}",
      commissionZeroCount: "No-commission records: {count}",
      instantDeduction: "Order deduction",
      walletCredit: "Wallet credit",
      deferredPayable: "Month-end payable",
      offlinePaid: "Offline paid",
      availableBalance: "Available balance",
      recoveryBalance: "Recovery due",
      monthlyProgress: "Monthly progress",
      nextTierGap: "To next tier",
      allTiersReached: "Highest tier reached",
      eventType: "Event type",
      balanceChange: "Balance change",
      recoveryChange: "Recovery change",
      returnNo: "Return number",
      currency: "Currency",
      calculatedAmount: "Calculated Amount",
      commission: "Commission",
      rate: "Rate",
      productBased: "By product",
      settled: "Settled",
      settlementMode: "Settlement Mode",
      no: "No",
      unsettled: "Unsettled",
      effectiveCommission: "Effective commission",
      pendingPayment: "Pending payment",
      time: "Time",
      orderNo: "Order Number",
      paymentAmount: "Payment Amount",
      paymentMethods: "Payment Method",
      label: "Label",
      role: "Role",
      username: "Username",
      customers: "Customers",
      customersCount: "{count} customers",
      version: "Version",
      phone: "Cell-phone",
      commissionBalance: "Commission Balance",
      signOut: "Sign out",
      roleCustomer: "Customer",
      roleSalesRep: "Sales Representative",
      roleUser: "System User",
      permissions: "Permissions",
      submitConfirmTitle: "Submit Order",
      submitConfirmMessage: "Submit {count} item(s), amount {amount}. It will enter the desktop collection list.",
      deleteConfirmTitle: "Delete Order",
      deleteConfirmMessage: "Delete order {orderNo}? Stock will be restored and this cannot be undone.",
      removeConfirmTitle: "Remove Item",
      removeConfirmMessage: "Remove \"{name}\" from cart?",
      buyAgainConfirmTitle: "Buy Again",
      buyAgainConfirmMessage: "Add items from order {orderNo} to cart? Quantities will follow current stock.",
      logoutConfirmTitle: "Sign Out",
      logoutConfirmMessage: "Sign out of the current account?",
      customerReminderTitle: "Customer Reminder",
      arrearsReminderTitle: "Arrears Reminder",
      arrearsReminderMessage: "Your current total amount owing is {amount}. Please handle it in time.",
      sampleReminderMessage: "You currently have {count} unreturned sample(s). Please handle it in time.",
      orderSubmitted: "Order submitted to the desktop collection list.",
      orderDuplicate: "This order was already submitted. Orders are open now.",
      deleteSuccess: "Order deleted and stock restored.",
      buyAgainAdded: "Added to cart: {count}; unavailable: {unavailable}.",
      cartNoPurchasable: "Cart has no purchasable items.",
      cartInvalidQuantity: "Item quantity must be a positive integer.",
      invalidLogin: "Invalid account or password, or mobile login is not enabled.",
      mobilePermissionDenied: "This user does not have mobile ordering permission.",
      loginExpired: "Login expired. Please log in again.",
      requestFailed: "Request failed. Please check the network.",
      selectDate: "Select date",
      selectMonth: "Select month",
      startDate: "Start date",
      endDate: "End date",
      datePickerTitle: "Select {field}",
      monthPickerTitle: "Set Month",
      prevMonth: "Previous month",
      nextMonth: "Next month",
      prevYear: "Previous year",
      nextYear: "Next year",
      today: "Today",
      thisMonth: "This month",
      clear: "Clear",
      statusPending: "Pending payment",
      statusPaid: "Settled",
      statusCompleted: "Completed"
    }
  };

  function icon(name) {
    return icons[name] || "";
  }

  function t(key, values = {}) {
    const dict = dictionaries[state.locale] || dictionaries.zh;
    const template = dict[key] || dictionaries.zh[key] || key;
    return template.replace(/\{(\w+)\}/g, (_match, name) => text(values[name]));
  }

  function text(value) {
    return value === undefined || value === null ? "" : String(value);
  }

  function syncDocumentLocale() {
    document.documentElement.lang = state.locale === "en" ? "en" : "zh-CN";
    document.title = t("appTitle");
  }

  function setLocale(locale) {
    state.locale = locale === "en" ? "en" : "zh";
    localStorage.setItem(localeKey, state.locale);
    syncDocumentLocale();
    render();
  }

  function languageSwitchHtml() {
    return `
      <div class="language-switch" role="group" aria-label="${escapeHtml(t("language"))}">
        <button type="button" data-locale="zh" class="${state.locale === "zh" ? "active" : ""}">${escapeHtml(t("zh"))}</button>
        <button type="button" data-locale="en" class="${state.locale === "en" ? "active" : ""}">${escapeHtml(t("en"))}</button>
      </div>`;
  }

  function bindLocaleButtons() {
    app.querySelectorAll("[data-locale]").forEach((button) => {
      button.onclick = () => setLocale(button.dataset.locale);
    });
  }

  function normalizeCurrency(value = {}) {
    const source = value && typeof value === "object" ? value : { code: value };
    const raw = text(source.code || source.currencyCode || source.currency_code || source.symbol || source.currencySymbol).trim();
    const upper = raw.toUpperCase();
    const code = CURRENCY_SYMBOL_CODES[raw] || CURRENCY_SYMBOL_CODES[upper] || upper || DEFAULT_CURRENCY.code;
    const symbol = text(source.symbol || source.currencySymbol).trim()
      || Object.entries(CURRENCY_SYMBOL_CODES).find(([, mapped]) => mapped === code)?.[0]
      || (code === DEFAULT_CURRENCY.code ? DEFAULT_CURRENCY.symbol : code);
    const moneyStep = moneyV2()?window.BusinessMoney.moneyPolicy(code,'business').step:code === DEFAULT_CURRENCY.code ? 100 : 1;
    return {
      code: code || DEFAULT_CURRENCY.code,
      symbol,
      name: text(source.name).trim() || (code === DEFAULT_CURRENCY.code ? DEFAULT_CURRENCY.name : code),
      moneyStep
    };
  }

  function activeCurrency() {
    const settings = state.catalog?.settings || {};
    const configured = settings.currency
      || (settings.currencyCode || settings.currencySymbol
        ? { code: settings.currencyCode, symbol: settings.currencySymbol, moneyStep: settings.moneyStep }
        : null)
      || state.publicConfig?.currency
      || DEFAULT_CURRENCY;
    return normalizeCurrency(configured);
  }

  function money(value) {
    return Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 0, minimumFractionDigits: 0 });
  }
  function moneyV2() {return state.publicConfig?.amountFormatVersion===2 || state.catalog?.amountFormatVersion===2 || state.catalog?.settings?.amountFormatVersion===2;}

  function currencySymbol() {
    return activeCurrency().symbol;
  }

  function currencyCode() {
    return activeCurrency().code;
  }

  function currencyMoneyStep() {
    return activeCurrency().moneyStep;
  }

  function currencyMoney(value) {
    return currencyMoneyFor(value,currencyCode());
  }

  function currencyMoneyFor(value, code) {
    const currency = normalizeCurrency({ code: code || currencyCode() });
    if(!moneyV2()) return `${currency.symbol} ${money(value)}`;
    const decimal=window.BusinessMoney.minorToDecimal(window.BusinessMoney.checkedMinor(Number(value || 0)),currency.code);
    const [whole,fraction]=decimal.split('.');
    return `${currency.symbol} ${whole.replace(/\B(?=(\d{3})+(?!\d))/g,',')}${fraction && (currency.code!=='NGN' || Number(fraction))?'.'+fraction:''}`;
  }

  function sampleQuantityText(value) {
    return t("sampleQuantityText", { count: money(value) });
  }

  function numeric(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function sizeSortValue(size) {
    const number = Number(size);
    return Number.isFinite(number) ? number : Number.MAX_SAFE_INTEGER;
  }

  function compareSortPath(left = [], right = []) {
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const leftValue = left[index] ?? Number.MAX_SAFE_INTEGER;
      const rightValue = right[index] ?? Number.MAX_SAFE_INTEGER;
      if (leftValue !== rightValue) return leftValue - rightValue;
    }
    return 0;
  }

  function compareMobileGoods(left = {}, right = {}) {
    return window.BusinessMobileGoodsOrder.compareMobileGoods(left, right);
  }

  function percentText(value) {
    const rate = Number(value || 0);
    if (!Number.isFinite(rate) || rate <= 0) return "0%";
    const percent = rate * 100;
    return `${Number(percent.toFixed(percent >= 1 ? 2 : 3))}%`;
  }

  function escapeHtml(value) {
    return text(value).replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "\"": "&quot;",
      "'": "&#39;"
    })[char]);
  }

  const bindingStorageKey = "businessManagerMobileBinding";
  function localLabel(zh, en) { return state.locale === "en" ? en : zh; }
  function sameBinding(left, right) {
    return Boolean(left?.receiverId && left?.ledgerIdentity && left.receiverId === right?.receiverId && left.ledgerIdentity === right?.ledgerIdentity);
  }
  function bindingHeaders(value) {
    return { "X-Mobile-Receiver-Id": value?.receiverId || "", "X-Mobile-Ledger-Id": value?.ledgerIdentity || "", "X-Mobile-Client-Version": "4" };
  }
  function sessionStorageKey() { return storageKey + ":" + (state.binding?.receiverId || "unbound") + ":" + (state.binding?.ledgerIdentity || "unbound"); }
  function companyLabel() { return state.binding?.companyName || state.publicConfig?.companyName || localLabel("公司名称未设置", "Company name not set"); }

  function renderCompanyEntry() {
    const info = state.publicConfig || {};
    app.innerHTML = '<main class="company-entry">' + languageSwitchHtml()
      + '<div class="company-entry-symbol" aria-hidden="true">' + icon("catalog") + '</div>'
      + '<h1>' + escapeHtml(localLabel("确认收单公司", "Confirm the receiving company")) + '</h1>'
      + '<p>' + escapeHtml(localLabel("同一 WiFi 可以连接多家公司，请核对后进入。", "Multiple companies can share this Wi-Fi. Check the destination before continuing.")) + '</p>'
      + '<section><span>' + escapeHtml(localLabel("订单将发送至", "Orders will be sent to")) + '</span><strong>' + escapeHtml(info.companyName || localLabel("等待连接", "Connecting")) + '</strong>'
      + '<small>' + escapeHtml(localLabel("连接短码", "Connection code")) + ' · ' + escapeHtml(info.connectionCode || "—") + '</small></section>'
      + (state.identityIssue ? '<div class="error" role="alert">' + escapeHtml(state.identityIssue) + '</div>' : '')
      + '<button type="button" class="primary-action" id="confirmCompanyEntry">' + escapeHtml(state.identityIssue ? localLabel("重新检查连接", "Check connection again") : localLabel("确认并进入此公司", "Confirm and continue")) + '</button></main>';
    bindLocaleButtons();
    app.querySelector("#confirmCompanyEntry").onclick = async () => {
      if (state.identityIssue || !info.receiverId || !info.ledgerIdentity) return boot();
      resetIdentityState();
      state.binding = { receiverId: info.receiverId, ledgerIdentity: info.ledgerIdentity, companyName: info.companyName, connectionCode: info.connectionCode };
      state.bindingVerified = true;
      state.identityIssue = "";
      localStorage.setItem(bindingStorageKey, JSON.stringify(state.binding));
      await boot();
    };
  }

  function reviewLegacyCache() {
    const legacy = state.legacyCache;
    if (!legacy) return;
    const owner = sessionKey();
    const names = (legacy.cart || []).slice(0, 8).map((line) => {
      const snapshot = line.snapshot || {};
      return (snapshot.name || snapshot.itemName || localLabel("商品", "Item")) + " × " + Number(line.quantity || 0);
    }).join("\n");
    showConfirm({
      title: localLabel("核对旧数据归属", "Review older data ownership"),
      message: companyLabel() + " · " + state.binding.connectionCode + "\n" + names + "\n" + localLabel("只有确认这些商品和待确认单属于本公司，才可恢复。旧版订单只查询原结果。", "Restore only if these items belong to this company. Legacy submissions are checked without resending."),
      confirmText: localLabel("确认属于此公司", "Belongs to this company"),
      onConfirm: () => {
        if (owner !== sessionKey()) return;
        if (legacy.cart?.length) { state.cart = legacy.cart; saveCart(); }
        if (legacy.pending?.body?.submissionProtocol === 2) {
          pendingSubmission = { ...legacy.pending, owner, legacy: true };
          localStorage.setItem(submissionKeyPrefix + owner, JSON.stringify(pendingSubmission));
        }
        localStorage.setItem(legacy.marker, "confirmed");
        state.legacyCache = null;
        render();
      }
    });
  }

  function sessionKey() {
    return `${state.binding?.receiverId || "unbound"}:${state.binding?.ledgerIdentity || "unbound"}:${state.actor?.type || "guest"}:${state.actor?.id || state.actor?.name || "guest"}`;
  }

  function cartStorageKey() {
    return `${cartKeyPrefix}${sessionKey()}`;
  }

  function saveSession() {
    if (!state.token || !state.actor) {
      sessionStorage.removeItem(sessionStorageKey());
      localStorage.removeItem(storageKey);
      return;
    }
    sessionStorage.setItem(sessionStorageKey(), JSON.stringify({ token: state.token, actor: state.actor, binding: state.binding }));
    localStorage.removeItem(storageKey);
  }

  function loadSession() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(sessionStorageKey()) || "null");
      if (saved?.token && saved?.actor && sameBinding(saved.binding, state.binding)) {
        state.token = saved.token;
        state.actor = saved.actor;
      }
    } catch {
      sessionStorage.removeItem(sessionStorageKey());
    }
    localStorage.removeItem(storageKey);
  }

  function saveCart() {
    localStorage.setItem(cartStorageKey(), JSON.stringify(state.cart));
  }

  function loadCart() {
    state.legacyCache = null;
    try {
      const savedCart = JSON.parse(localStorage.getItem(cartStorageKey()) || "[]");
      state.cart = Array.isArray(savedCart) ? savedCart.slice(0, 200) : [];
      const selection = JSON.parse(localStorage.getItem(cartStorageKey() + ":customer") || "null");
      if (state.actor.type === "customer") selectOrderCustomer(state.actor);
      else if (selection?.id) selectOrderCustomer(selection);
      const savedSubmission = JSON.parse(localStorage.getItem(submissionKeyPrefix + sessionKey()) || "null");
      pendingSubmission = savedSubmission?.owner === sessionKey()
        && ([3, 4].includes(savedSubmission.body?.submissionProtocol) && sameBinding(savedSubmission.body, state.binding)
          || savedSubmission.legacy === true && savedSubmission.body?.submissionProtocol === 2) ? savedSubmission : null;
      const oldOwner = state.binding.ledgerIdentity + ":" + state.actor.type + ":" + (state.actor.id || state.actor.name);
      const legacyKeys = [cartKeyPrefix + oldOwner, cartKeyPrefix + state.actor.type + ":" + state.actor.name];
      const legacyPending = JSON.parse(localStorage.getItem(submissionKeyPrefix + oldOwner) || "null");
      for (const key of legacyKeys) {
        const marker = cartKeyPrefix + "confirmed:" + state.binding.receiverId + ":" + key;
        if (localStorage.getItem(marker)) continue;
        const cart = JSON.parse(localStorage.getItem(key) || "[]");
        if ((!state.cart.length && Array.isArray(cart) && cart.length) || !pendingSubmission && legacyPending?.owner === oldOwner) {
          state.legacyCache = { marker, cart: !state.cart.length && Array.isArray(cart) ? cart.slice(0, 200) : [], pending: legacyPending?.owner === oldOwner ? legacyPending : null };
          break;
        }
      }
    } catch (_) { state.cart = []; }
    state.cartQuantityDrafts = {};
  }

  async function api(path, options = {}) {
    const epoch = sessionEpoch;
    const controller = new AbortController();
    activeRequests.add(controller);
    const requestBinding = state.binding;
    const publicRequest = path === "/mobile/public-config";
    if (!publicRequest && !state.bindingVerified) { activeRequests.delete(controller); throw Object.assign(new Error("请先核对收单公司。"), { code: "MOBILE_BINDING_REQUIRED", status: 409 }); }
    const headers = { ...(options.headers || {}), ...(!publicRequest ? bindingHeaders(requestBinding) : {}), 'x-mobile-money-format':'2' };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    try {
    const response = await fetch(path, {
      ...options,
      signal: controller.signal,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(moneyV2()?window.BusinessMoneyWire.transform({...options.body,amountFormatVersion:2},{currencyCode:options.body.confirmedCurrency || currencyCode(),input:true}):options.body)
    });
    let payload = await response.json().catch(() => ({}));
    if (epoch !== sessionEpoch) throw Object.assign(new Error("Superseded session"), { name: "AbortError", stale: true });
    if(payload.amountFormatVersion===2 && payload.amountEncoding==='decimal') payload=window.BusinessMoneyWire.transform(payload,{direction:'decode',currencyCode:payload.currencyCode});
    if (!publicRequest && response.ok && !sameBinding(requestBinding, { receiverId: response.headers.get("x-mobile-receiver-id"), ledgerIdentity: response.headers.get("x-mobile-ledger-id") }) || (!response.ok && ["MOBILE_IDENTITY_MISMATCH", "MOBILE_BINDING_REQUIRED"].includes(payload.code))) {
      state.identityIssue = localLabel("收单公司或账本已变化，已停止请求。请重新扫描原公司的二维码。待确认订单仍保留在原公司下。", "Receiver or ledger changed. Scan the intended company QR code again. Pending orders remain with the original company.");
      state.bindingVerified = false;
      resetIdentityState();
      renderLogin();
      throw Object.assign(new Error(state.identityIssue), { code: "MOBILE_IDENTITY_MISMATCH", status: 409, stale: true });
    }
    if (!response.ok) {
      const error = new Error(payload.error || t("requestFailed"));
      error.status = response.status;
      error.code = payload.code;
      error.priceChange = payload.priceChange;
      if (payload.localizedKey) error.localizedKey = payload.localizedKey;
      if (response.status === 401 && !String(path || "").startsWith("/mobile/auth/login")) {
        error.localizedKey = "loginExpired";
        resetIdentityState();
        saveSession();
        setErrorKey("loginExpired");
        renderLogin();
      }
      throw error;
    }
    return payload;
    } catch (error) {
      if (epoch !== sessionEpoch || error.name === "AbortError") error.stale = true;
      throw error;
    } finally {
      activeRequests.delete(controller);
    }
  }

  function motionEnabled() {
    return window.BusinessUIMotion?.enabled?.() ?? !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  }

  function cancelMobileSummaryMotion() {
    mobileSummaryMotion?.cancel?.();
    window.BusinessUIMotion?.cancel?.(mobileSummaryNode);
    mobileSummaryNode?.classList?.remove("motion-summary-pending", "motion-summary-revealing");
    mobileSummaryMotion = null;
    mobileSummaryNode = null;
  }

  function enterMobileSummary(node) {
    if (!node) return;
    if (!motionEnabled() || !window.BusinessUIMotion?.enterSummary) {
      node.classList.remove("motion-summary-pending", "motion-summary-revealing");
      return;
    }
    mobileSummaryNode = node;
    mobileSummaryMotion = window.BusinessUIMotion.enterSummary(node);
    Promise.resolve(mobileSummaryMotion.finished).finally(() => {
      if (mobileSummaryNode === node) {
        mobileSummaryMotion = null;
        mobileSummaryNode = null;
      }
    });
  }

  function currentContentDepth() {
    if (isLandscape()) return "";
    if (state.orderDetail) return `order:${text(state.orderDetail.orderNo || "")}`;
    if (state.view === "customers" && state.selectedCustomerDetailId) return `customer:${state.selectedCustomerDetailId}`;
    return "";
  }

  function finishAfterMotion(selector, callback, duration = 220) {
    const node = app.querySelector(selector);
    if (node?.dataset.motionExitComplete === "true") {
      delete node.dataset.motionExitComplete;
      return Promise.resolve(callback?.());
    }
    if (!node || !motionEnabled()) {
      return Promise.resolve(callback?.());
    }
    if (window.BusinessUIMotion?.leaveBackdrop && window.BusinessUIMotion?.leaveLayer) {
      const layer = node.querySelector(".bottom-sheet, .confirm-dialog") || node.firstElementChild;
      const type = layer?.classList.contains("bottom-sheet") ? "bottom-sheet" : "dialog";
      node.style.pointerEvents = "none";
      const backdropMotion = window.BusinessUIMotion.leaveBackdrop(node, { retain: true });
      const layerMotion = window.BusinessUIMotion.leaveLayer(layer, { type, retain: true });
      return Promise.all([backdropMotion.finished, layerMotion.finished])
        .then(() => callback?.())
        .finally(() => {
          node.style.removeProperty("pointer-events");
          backdropMotion.release?.();
          layerMotion.release?.();
        });
    }
    node.classList.add("is-leaving");
    return new Promise((resolve) => {
      window.setTimeout(() => resolve(callback?.()), duration);
    });
  }

  function waitForLayerRemoval(node, timeout = 600) {
    if (!node?.isConnected) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        window.clearTimeout(timer);
        resolve();
      };
      const observer = new MutationObserver(() => {
        if (!node.isConnected) finish();
      });
      const timer = window.setTimeout(finish, timeout);
      observer.observe(app, { childList: true, subtree: true });
    });
  }

  function bottomSheetCloseControl(sheet) {
    return sheet?.querySelector("#cancelDatePicker, #cancelCategorySheet, #cancelCustomerPicker, #closeSharePreview");
  }

  function bindBottomSheetDrag() {
    const sheet = app.querySelector(".bottom-sheet");
    if (!sheet || sheet.dataset.dragReady === "true") return;
    const closeControl = bottomSheetCloseControl(sheet);
    if (!closeControl) return;
    sheet.dataset.dragReady = "true";
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "sheet-drag-handle";
    handle.setAttribute("aria-label", t("cancel"));
    handle.title = t("cancel");
    sheet.prepend(handle);
    let startY = 0;
    let lastY = 0;
    let startTime = 0;
    let dragging = false;
    const backdrop = sheet.closest(".sheet-backdrop");
    const resetInlineStyles = () => {
      sheet.style.transform = "";
      sheet.style.transition = "";
      if (backdrop) backdrop.style.opacity = "";
      document.body.classList.remove("sheet-dragging");
    };
    const cancelDrag = (distance = 0) => {
      if (!motionEnabled()) return resetInlineStyles();
      const motion = window.BusinessUIMotion?.animate?.(sheet, [
        { transform: `translate3d(0, ${Math.max(0, distance)}px, 0)` },
        { transform: "translate3d(0, 0, 0)" }
      ], { duration: 180, easing: window.BusinessUIMotion.presets.ease });
      Promise.resolve(motion?.finished).finally(resetInlineStyles);
      if (backdrop) window.BusinessUIMotion?.animate?.(backdrop, [{ opacity: Number(backdrop.style.opacity || 1) }, { opacity: 1 }], { duration: 160 });
    };
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || state.loading || sheet.querySelector(".is-loading, [aria-busy='true']")) return;
      dragging = true;
      startY = event.clientY;
      lastY = event.clientY;
      startTime = performance.now();
      handle.setPointerCapture?.(event.pointerId);
      document.body.classList.add("sheet-dragging");
      sheet.getAnimations?.().forEach((animation) => animation.cancel());
      event.preventDefault();
    });
    handle.addEventListener("pointermove", (event) => {
      if (!dragging) return;
      lastY = event.clientY;
      const distance = Math.max(0, lastY - startY);
      sheet.style.transform = `translate3d(0, ${distance}px, 0)`;
      if (backdrop) backdrop.style.opacity = String(Math.max(0.42, 1 - distance / Math.max(1, sheet.clientHeight) * 0.58));
    });
    const finishDrag = (event) => {
      if (!dragging) return;
      dragging = false;
      handle.releasePointerCapture?.(event.pointerId);
      const distance = Math.max(0, lastY - startY);
      const elapsed = Math.max(16, performance.now() - startTime);
      const velocity = distance / elapsed;
      const shouldClose = distance >= sheet.clientHeight * 0.3 || velocity >= 0.65;
      if (!shouldClose) {
        cancelDrag(distance);
        return;
      }
      document.body.classList.remove("sheet-dragging");
      if (!motionEnabled()) {
        resetInlineStyles();
        closeControl.click();
        return;
      }
      const motion = window.BusinessUIMotion?.animate?.(sheet, [
        { transform: `translate3d(0, ${distance}px, 0)` },
        { transform: "translate3d(0, 100%, 0)" }
      ], { duration: 180, easing: window.BusinessUIMotion.presets.easeIn, retain: true });
      const backdropMotion = backdrop
        ? window.BusinessUIMotion?.animate?.(backdrop, [
          { opacity: Number(backdrop.style.opacity || 1) },
          { opacity: 0 }
        ], { duration: 160, easing: window.BusinessUIMotion.presets.easeIn, retain: true })
        : null;
      Promise.all([motion?.finished, backdropMotion?.finished]).then(() => {
        if (backdrop) backdrop.dataset.motionExitComplete = "true";
        closeControl.click();
        return waitForLayerRemoval(backdrop || sheet);
      }).finally(() => {
        resetInlineStyles();
        motion?.release?.();
        backdropMotion?.release?.();
      });
    };
    handle.addEventListener("pointerup", finishDrag);
    handle.addEventListener("pointercancel", (event) => {
      if (!dragging) return;
      dragging = false;
      handle.releasePointerCapture?.(event.pointerId);
      cancelDrag(Math.max(0, lastY - startY));
    });
  }

  function animateCartBadge() {
    if (motionEnabled()) pendingCartBadgeMotion = true;
  }

  function animateCartLineChange(goodsId) {
    if (motionEnabled()) pendingCartLineMotionId = String(goodsId || "");
  }

  function setError(error) {
    if (error?.stale) return;
    if (messageTimer) {
      clearTimeout(messageTimer);
      messageTimer = 0;
    }
    state.errorKey = error?.localizedKey || "";
    state.error = state.errorKey ? "" : error ? text(error.message || error) : "";
    state.message = "";
  }

  function setErrorKey(key) {
    if (messageTimer) {
      clearTimeout(messageTimer);
      messageTimer = 0;
    }
    state.errorKey = text(key);
    state.error = "";
    state.message = "";
  }

  function currentErrorText() {
    return state.errorKey ? t(state.errorKey) : text(state.error);
  }

  function setMessage(message, options = {}) {
    if (messageTimer) {
      clearTimeout(messageTimer);
      messageTimer = 0;
    }
    state.message = text(message);
    state.errorKey = "";
    state.error = "";
    const timeoutMs = Number(options.timeoutMs || 0);
    if (timeoutMs > 0 && state.message) {
      const expected = state.message;
      messageTimer = setTimeout(() => {
        if (state.message === expected) {
          state.message = "";
          syncStatusBanner();
        }
      }, timeoutMs);
    }
  }

  function directChildByClass(parent, className) {
    return Array.from(parent?.children || []).find((node) => node.classList.contains(className)) || null;
  }

  function syncStatusBanner() {
    const content = app.querySelector(".content");
    if (!content) {
      render();
      return;
    }
    const error = directChildByClass(content, "error");
    if (error && !currentErrorText()) error.remove();
    let notice = directChildByClass(content, "notice");
    if (!state.message) {
      if (notice) notice.remove();
      return;
    }
    if (!notice) {
      notice = document.createElement("div");
      notice.className = "notice";
      content.insertBefore(notice, content.firstChild);
    }
    notice.textContent = state.message;
  }

  function debounceSearchRefresh(callback) {
    if (searchRefreshTimer) clearTimeout(searchRefreshTimer);
    searchRefreshTimer = setTimeout(() => {
      searchRefreshTimer = 0;
      callback();
    }, 120);
  }

  function currentHistoryLayer() {
    if (state.confirm) return "confirm";
    if (state.sharePreview) return "sharePreview";
    if (state.datePicker) return "datePicker";
    if (state.customerPickerOpen) return "customerPicker";
    if (state.categorySheetOpen) return "categorySheet";
    if (state.cartDrawerOpen && !wideLayout) return "cartDrawer";
    return "";
  }

  function mobileHistoryState(extra = {}) {
    return {
      mobileApp: true,
      view: text(state.view || firstAllowedView()),
      orderNo: text(state.orderDetail?.orderNo || ""),
      selectedCustomerName: text(state.selectedCustomerDetail || ""),
      selectedCustomerDetailId: Number(state.selectedCustomerDetailId || 0),
      customerOrderPage: Number(state.customerOrders?.page || 1),
      customerOrderSegment: text(state.customerOrders?.segment || 'all'),
      customerInfoExpanded: state.customerInfoExpanded === true,
      layer: currentHistoryLayer(),
      ...extra
    };
  }

  function sameMobileHistoryState(left = {}, right = {}) {
    return text(left.view) === text(right.view)
      && text(left.orderNo) === text(right.orderNo)
      && text(left.selectedCustomerName) === text(right.selectedCustomerName)
      && Number(left.selectedCustomerDetailId || 0) === Number(right.selectedCustomerDetailId || 0)
      && Number(left.customerOrderPage || 1) === Number(right.customerOrderPage || 1)
      && text(left.customerOrderSegment || 'all') === text(right.customerOrderSegment || 'all')
      && Boolean(left.customerInfoExpanded) === Boolean(right.customerInfoExpanded)
      && text(left.layer) === text(right.layer);
  }

  function canUseMobileHistory() {
    return Boolean(window.history?.pushState && window.history?.replaceState);
  }

  function replaceMobileHistory() {
    if (!canUseMobileHistory()) return;
    window.history.replaceState(mobileHistoryState(), "", window.location.href);
    mobileHistoryReady = true;
  }

  function pushMobileHistory() {
    if (!mobileHistoryReady || restoringMobileHistory || !canUseMobileHistory()) return;
    const current = window.history.state;
    const next = mobileHistoryState();
    if (current?.mobileApp && sameMobileHistoryState(current, next)) return;
    window.history.pushState(next, "", window.location.href);
  }

  function replaceCurrentMobileHistory() {
    if (!mobileHistoryReady || restoringMobileHistory || !canUseMobileHistory()) return;
    window.history.replaceState(mobileHistoryState(), "", window.location.href);
  }

  function goBackIfCurrentLayer(layer, fallback) {
    const current = window.history.state;
    if (
      mobileHistoryReady
      && !restoringMobileHistory
      && current?.mobileApp
      && text(current.layer) === layer
    ) {
      window.history.back();
      return true;
    }
    fallback?.();
    return false;
  }

  function goBackIfCurrentHistoryState(matches, fallback) {
    const current = window.history.state;
    if (
      mobileHistoryReady
      && !restoringMobileHistory
      && current?.mobileApp
      && matches?.(current)
    ) {
      window.history.back();
      return true;
    }
    fallback?.();
    return false;
  }

  function clearMobileHistory() {
    mobileHistoryReady = false;
    if (canUseMobileHistory()) {
      window.history.replaceState({ mobileApp: false }, "", window.location.href);
    }
  }

  function restoreLayerFromHistory(layer) {
    nextMobileRequestId('confirmation');
    const target = text(layer);
    state.categorySheetOpen = target === "categorySheet";
    state.customerPickerOpen = target === "customerPicker";
    state.cartDrawerOpen = target === "cartDrawer";
    if (target !== "customerPicker") state.customerPickerFilter = "";
    if (target !== "confirm") state.confirm = null;
    if (target !== "sharePreview") disposeSharePreview();
    if (target !== "datePicker") state.datePicker = null;
    if (target === "sharePreview" && !state.sharePreview) {
      // The image blob URL is intentionally not serialized into history.
    }
    if (target === "datePicker" && !state.datePicker) {
      // Date picker draft state is intentionally not serialized into history.
    }
  }

  async function restoreOrderDetailFromHistory(orderNo) {
    const requestId = nextMobileRequestId("orderDetail");
    const view = state.view;
    const normalized = text(orderNo).trim();
    if (!normalized) {
      state.orderDetail = null;
      return;
    }
    const localOrder = orderByNo(normalized);
    if (localOrder?.items?.length) {
      state.orderDetail = localOrder;
      return;
    }
    try {
      const result = await api(`/mobile/orders/${encodeURIComponent(normalized)}`);
      if (!isLatestMobileRequest("orderDetail", requestId) || state.view !== view) return;
      state.orderDetail = result.order || null;
    } catch (error) {
      if (error.stale || !isLatestMobileRequest("orderDetail", requestId) || state.view !== view) return;
      state.orderDetail = null;
      setError(error);
    }
  }

  async function restoreMobileHistory(snapshot = {}) {
    if (!snapshot?.mobileApp) return;
    nextMobileRequestId('confirmation');
    const requestId = ++historyRestoreRequestId;
    restoringMobileHistory = true;
    try {
      const nextView = text(snapshot.view || firstAllowedView());
      state.view = nextView || firstAllowedView();
      ensureAllowedView();
      // Old name-only history cannot identify a customer safely. Keep the list.
      const detailCustomerId = Number(snapshot.selectedCustomerDetailId);
      clearSelectedCustomerDetail();
      if (state.view === "customers" && Number.isSafeInteger(detailCustomerId) && detailCustomerId > 0) {
        const detailRequestId = nextMobileRequestId('customerDetail');
        const isCurrent = () => requestId === historyRestoreRequestId && state.view === 'customers'
          && isLatestMobileRequest('customerDetail', detailRequestId);
        try {
          const result = await api(`/mobile/customers?customerId=${encodeURIComponent(detailCustomerId)}&page=1&pageSize=1`);
          if (!isCurrent()) return;
          const customer = (result.customers || []).find(row => Number(row.id) === detailCustomerId);
          if (customer) {
            selectCustomerDetail(customer);
            const historyPage=Number(snapshot.customerOrderPage);
            state.customerOrders.page=Number.isSafeInteger(historyPage) && historyPage>0 ? historyPage : 1;
            state.customerOrders.segment=['all','arrears','pending'].includes(snapshot.customerOrderSegment) ? snapshot.customerOrderSegment : 'all';
            state.customerInfoExpanded=snapshot.customerInfoExpanded === true;
          }
          else setError(localLabel('客户已变化或无权访问，请刷新后重试。', 'The customer is unavailable. Refresh and try again.'));
        } catch (error) {
          if (!isCurrent()) return;
          if (!error.stale) setError(error);
        }
      }
      restoreLayerFromHistory(snapshot.layer);
      await restoreOrderDetailFromHistory(snapshot.orderNo);
      if (requestId !== historyRestoreRequestId) return;
      mobileViewDirection = -1;
      render();
    } finally {
      if (requestId === historyRestoreRequestId) restoringMobileHistory = false;
    }
  }

  window.addEventListener("popstate", (event) => {
    if (!event.state?.mobileApp) return;
    if (!state.token || !state.actor) {
      if (window.history.length > 1) window.history.back();
      return;
    }
    restoreMobileHistory(event.state);
  });

  function bindLoginSuggestionButtons() {
    app.querySelectorAll("[data-login-suggestion]").forEach((button) => {
      button.onclick = () => {
        const accountInput = app.querySelector("input[name='account']");
        state.loginQuery = button.dataset.loginSuggestion || "";
        if (accountInput) {
          accountInput.value = state.loginQuery;
          accountInput.focus();
        }
      };
    });
  }

  function updateLoginSuggestions() {
    const list = app.querySelector("#loginAccountSuggestions");
    if (list) {
      list.innerHTML = (state.loginSuggestions || [])
        .map((name) => `<option value="${escapeHtml(name)}"></option>`)
        .join("");
    }
    const quickList = app.querySelector("#loginSuggestionList");
    if (quickList) {
      quickList.innerHTML = loginSuggestionButtonsHtml();
      bindLoginSuggestionButtons();
    }
  }

  async function loadLoginSuggestions(query = "") {
    const requestId = ++loginSuggestRequestId;
    const keyword = text(query).trim();
    if (!keyword) {
      state.loginSuggestions = [];
      updateLoginSuggestions();
      return;
    }
    const params = new URLSearchParams({
      type: state.loginType,
      q: keyword
    });
    const result = await api(`/mobile/auth/accounts?${params.toString()}`);
    if (requestId !== loginSuggestRequestId) return;
    state.loginSuggestions = result.accounts || [];
    updateLoginSuggestions();
  }

  async function loadPublicConfig() {
    try {
      const result = await api("/mobile/public-config");
      state.publicConfig = { ...result, companyName: text(result.companyName).trim(), brandText: text(result.brandText).trim(), appVersion: text(result.appVersion).trim(), currency: normalizeCurrency(result.currency) };
      const query = new URLSearchParams(location.search);
      const explicit = query.has("receiver") || query.has("ledger");
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(bindingStorageKey) || "null"); } catch (_) {}
      const expected = explicit ? { receiverId: query.get("receiver"), ledgerIdentity: query.get("ledger") } : saved;
      if (!result.receiverId || !result.ledgerIdentity || Number(result.minimumClientVersion) > 4) {
        state.identityIssue = localLabel("收单软件与移动页面版本不匹配，请在电脑端更新后重新扫码。", "Update the receiving desktop and scan its new QR code.");
        state.bindingVerified = false;
        return false;
      }
      if (expected && !sameBinding(expected, result)) {
        state.identityIssue = localLabel("入口与收单公司身份不一致。可能是 IP 地址已改变或账本已恢复，请重新扫描目标公司电脑上的二维码。", "This address no longer matches the expected company or ledger. Scan the QR code on the intended desktop.");
        state.bindingVerified = false;
        return false;
      }
      state.identityIssue = "";
      state.bindingVerified = sameBinding(saved, result);
      state.binding = state.bindingVerified ? { receiverId: result.receiverId, ledgerIdentity: result.ledgerIdentity, companyName: result.companyName, connectionCode: result.connectionCode } : null;
      if (state.bindingVerified) localStorage.setItem(bindingStorageKey, JSON.stringify(state.binding));
      return state.bindingVerified;
    } catch (error) {
      state.bindingVerified = false;
      state.identityIssue = localLabel("暂时无法核对收单公司。请检查 WiFi 与收单电脑，连接恢复后重试。", "Cannot verify the receiving company. Check Wi-Fi and the desktop, then retry.");
      return false;
    }
  }

  function goodsById(goodsId) {
    const cache = companyGoodsCache(), id = Number(goodsId), cached = cache.get(id);
    if (cached) { cache.delete(id); cache.set(id, cached); }
    return cached?.row
      || (state.catalog.goods || []).find((item) => Number(item.id) === Number(goodsId))
      || (state.catalog.goodsMeta || []).find((item) => Number(item.id) === Number(goodsId))
      || (cartLine(goodsId)?.snapshot ? { id, ...cartLine(goodsId).snapshot } : null);
  }

  function goodsMetaById(goodsId) { return goodsById(goodsId); }

  function cartLine(goodsId) {
    return state.cart.find((item) => Number(item.goodsId) === Number(goodsId)) || null;
  }

  function cartDraftKey(goodsId) {
    return String(Number(goodsId || 0));
  }

  function cartQuantityDraft(goodsId) {
    const key = cartDraftKey(goodsId);
    return Object.prototype.hasOwnProperty.call(state.cartQuantityDrafts, key) ? state.cartQuantityDrafts[key] : null;
  }

  function setCartQuantityDraft(goodsId, value) {
    const key = cartDraftKey(goodsId);
    if (!Number(key)) return;
    state.cartQuantityDrafts[key] = text(value);
  }

  function clearCartQuantityDraft(goodsId) {
    const key = cartDraftKey(goodsId);
    if (Object.prototype.hasOwnProperty.call(state.cartQuantityDrafts, key)) delete state.cartQuantityDrafts[key];
  }

  function cartQuantity(goodsId) {
    const line = cartLine(goodsId);
    const goods = goodsById(goodsId);
    if (!line || !goods || Number(goods.stock || 0) <= 0) return 0;
    return Math.min(Number(goods.stock || 0), Math.max(0, Number(line.quantity || 0)));
  }

  function compactDisplayName(value) {
    return text(value).replace(/[\/,]+/g, " ").replace(/\s+/g, " ").trim();
  }

  function goodsDisplayName(goods = {}) {
    const categoryName = compactDisplayName(goods.categoryName || categoryPath(goods.categoryId));
    return window.BusinessGoodsName.canonicalGoodsDisplayName({
      ...goods,
      goodsName: goods.goodsName || goods.name,
      categoryName
    });
  }

  function orderItemDisplayName(item = {}, goods = {}) {
    return window.BusinessGoodsName.canonicalGoodsDisplayName({
      ...goods,
      snapshotName: item.itemName,
      itemName: item.itemName || item.name,
      goodsName: goods.goodsName || goods.name,
      categoryName: goods.categoryName || categoryPath(goods.categoryId)
    }) || compactDisplayName(item.itemName || item.name);
  }

  function goodsCartSnapshot(goods = {}) {
    const price = Number(goods.price ?? goods.unitPrice ?? 0);
    const originalPrice = Number(goods.originalPrice ?? goods.basePrice ?? goods.listPrice ?? price);
    return {
      goodsId: Number(goods.id || goods.goodsId || 0),
      name: goodsDisplayName(goods),
      color: goods.color || "",
      size: goods.size || "",
      originalPrice,
      discount: goods.discount === undefined || goods.discount === null || goods.discount === "" ? "" : Number(goods.discount),
      price,
      stock: Number(goods.stock || 0),
      active: goods.active !== false,
      categoryName: goods.categoryName || "",
      categorySortPath: Array.isArray(goods.categorySortPath) ? goods.categorySortPath : [],
      colorPriority: numeric(goods.colorPriority, Number.MAX_SAFE_INTEGER),
      priority: numeric(goods.priority),
      priceFallback: false
    };
  }

  function orderItemSnapshot(item = {}) {
    const price = Number(item.unitPrice ?? item.price ?? 0);
    return {
      goodsId: Number(item.goodsId || 0),
      name: item.itemName || item.name || "",
      color: item.color || "",
      size: item.size || "",
      originalPrice: price,
      discount: "",
      price,
      stock: 0,
      active: false,
      categoryName: item.categoryName || "",
      categorySortPath: Array.isArray(item.categorySortPath) ? item.categorySortPath : [],
      colorPriority: numeric(item.colorPriority, Number.MAX_SAFE_INTEGER),
      priority: numeric(item.priority),
      priceFallback: true
    };
  }

  function cartLineSnapshot(line = {}) {
    const meta = goodsMetaById(line.goodsId);
    if (meta) return goodsCartSnapshot(meta);
    return line.snapshot || {};
  }

  function discountDisplay(snapshot = {}) {
    if (snapshot.priceFallback || snapshot.discount === "" || snapshot.discount === undefined || snapshot.discount === null) return "-";
    return discountText(snapshot.discount);
  }

  function cartDisplayLines() {
    return state.cart
      .map((line) => {
        const goods = goodsById(line.goodsId);
        const snapshot = cartLineSnapshot(line);
        const stock = Number(goods?.stock || 0);
        const available = Boolean(goods && stock > 0);
        const draft = cartQuantityDraft(line.goodsId);
        const quantityText = draft !== null ? draft : String(available ? Math.min(stock, Math.max(0, Number(line.quantity || 0))) : 0);
        const rawQuantity = text(quantityText).trim();
        const parsedQuantity = Number(rawQuantity);
        const invalidQuantity = available && (!rawQuantity || !Number.isSafeInteger(parsedQuantity) || parsedQuantity <= 0
          || draft === null && !Number.isSafeInteger(Number(line.quantity)));
        const quantity = available && !invalidQuantity ? Math.min(stock, Math.max(0, parsedQuantity)) : 0;
        return {
          line,
          goods,
          snapshot,
          available,
          quantity,
          quantityText,
          invalidQuantity,
          stock
        };
      })
      .filter((item) => item.goods || item.snapshot?.goodsId || item.snapshot?.name)
      .sort((left, right) => compareMobileGoods(left.snapshot, right.snapshot));
  }

  function purchasableCartLines() {
    return cartDisplayLines().filter((item) => item.available && !item.invalidQuantity && Number(item.quantity || 0) > 0);
  }

  function cartHasInvalidQuantity() {
    return cartDisplayLines().some((item) => item.available && item.invalidQuantity);
  }

  function cartTotal() {
    return purchasableCartLines().reduce((sum, item) => sum + Number(item.goods?.price || 0) * Number(item.quantity || 0), 0);
  }

  function cartCount() {
    return purchasableCartLines().reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  }

  function showInlineCartFeedback(goodsId) {
    const row = app.querySelector('.goods-card[data-mobile-row="goods:' + Number(goodsId) + '"]');
    const stock = row?.querySelector('.goods-stock');
    if (!stock) return;
    stock.querySelector('.goods-add-feedback')?.remove();
    const feedback = document.createElement('span');
    feedback.className = 'goods-add-feedback';
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-label', t('addedToCart'));
    feedback.title = t('addedToCart');
    feedback.textContent = localLabel('已加入', 'Added');
    stock.append(feedback);
    setTimeout(() => feedback.remove(), 1600);
  }

  function addToCart(goodsId) {
    if (!canOrder()) return;
    const goods = goodsById(goodsId);
    if (!goods || Number(goods.stock || 0) <= 0) {
      setMessage(t("outOfStock"), { timeoutMs: 1000 });
      render();
      return;
    }
    const line = cartLine(goodsId);
    if (line) {
      line.quantity = Math.min(Number(goods.stock || 0), Number(line.quantity || 0) + 1);
      line.snapshot = goodsCartSnapshot(goods);
      line.unavailableReason = "";
    } else {
      state.cart.push({ goodsId, quantity: 1, snapshot: goodsCartSnapshot(goods) });
    }
    clearCartQuantityDraft(goodsId);
    saveCart();
    animateCartBadge();
    animateCartLineChange(goodsId);
    render();
    showInlineCartFeedback(goodsId);
  }

  function updateCart(goodsId, quantity, options = {}) {
    const goods = goodsById(goodsId);
    const nextQuantity = Math.max(0, Math.min(Number(goods?.stock || 0), Number(quantity || 0)));
    state.cart = state.cart
      .map((item) => Number(item.goodsId) === Number(goodsId) ? { ...item, quantity: nextQuantity, snapshot: goods ? goodsCartSnapshot(goods) : item.snapshot } : item)
      .filter((item) => item.goodsId || item.snapshot?.goodsId || item.snapshot?.name);
    if (!options.preserveDraft) clearCartQuantityDraft(goodsId);
    saveCart();
    animateCartBadge();
    animateCartLineChange(goodsId);
    if (options.errorKey) setErrorKey(options.errorKey);
    render();
  }

  function commitCartQuantityInput(goodsId, value) {
    const rawQuantity = text(value).trim();
    const quantity = Number(rawQuantity);
    if (!rawQuantity || !Number.isSafeInteger(quantity) || quantity <= 0) {
      setCartQuantityDraft(goodsId, value);
      updateCart(goodsId, 0, { preserveDraft: true, errorKey: "cartInvalidQuantity" });
      return;
    }
    setError("");
    updateCart(goodsId, quantity);
  }

  function syncCartSubmitState() {
    const submit = app.querySelector("#submitOrder");
    if (!submit) return;
    submit.disabled = Boolean(
      state.loading
      || cartHasInvalidQuantity()
      || !purchasableCartLines().length
      || (canSelectOrderCustomer() && !state.selectedCustomer)
    );
  }

  function removeCart(goodsId) {
    state.cart = state.cart.filter((item) => Number(item.goodsId) !== Number(goodsId));
    clearCartQuantityDraft(goodsId);
    saveCart();
    animateCartBadge();
    render();
  }

  function addUnavailableCartLine(item = {}, reason = "unavailable") {
    const goodsId = Number(item.goodsId || 0);
    if (!goodsId) return;
    const meta = goodsMetaById(goodsId);
    const snapshot = meta ? goodsCartSnapshot(meta) : orderItemSnapshot(item);
    const line = cartLine(goodsId);
    if (line) {
      line.quantity = 0;
      line.snapshot = snapshot;
      line.unavailableReason = reason;
    } else {
      state.cart.push({ goodsId, quantity: 0, snapshot, unavailableReason: reason });
    }
    clearCartQuantityDraft(goodsId);
  }

  function categoriesByParent() {
    const map = new Map();
    for (const category of state.catalog.categories || []) {
      const parentId = Number(category.parentId || 0);
      if (!map.has(parentId)) map.set(parentId, []);
      map.get(parentId).push(category);
    }
    for (const list of map.values()) {
      list.sort((left, right) => Number(left.priority || 0) - Number(right.priority || 0) || text(left.name).localeCompare(text(right.name)));
    }
    return map;
  }

  function categoryById(categoryId) {
    return (state.catalog.categories || []).find((item) => Number(item.id) === Number(categoryId)) || null;
  }

  function categoryPath(categoryId) {
    const byId = new Map((state.catalog.categories || []).map((item) => [Number(item.id), item]));
    const names = [];
    let current = byId.get(Number(categoryId));
    const guard = new Set();
    while (current && !guard.has(Number(current.id))) {
      guard.add(Number(current.id));
      names.unshift(current.name);
      current = byId.get(Number(current.parentId || 0));
    }
    return names.join(" / ");
  }

  function categorySearchText(categoryId = state.selectedCategoryId) {
    return categoryPath(categoryId).replace(/\s*\/\s*/g, ",");
  }

  function categoryAncestorIds(categoryId) {
    const byId = new Map((state.catalog.categories || []).map((item) => [Number(item.id), item]));
    const ids = [];
    let current = byId.get(Number(categoryId));
    const guard = new Set();
    while (current && !guard.has(Number(current.id))) {
      guard.add(Number(current.id));
      const parentId = Number(current.parentId || 0);
      if (parentId) ids.unshift(parentId);
      current = byId.get(parentId);
    }
    return ids;
  }

  function categoryDescendantIds(categoryId) {
    const start = Number(categoryId || 0);
    if (!start) return null;
    const map = categoriesByParent();
    const ids = new Set([start]);
    const visit = (id) => {
      for (const child of map.get(Number(id)) || []) {
        const childId = Number(child.id);
        if (ids.has(childId)) continue;
        ids.add(childId);
        visit(childId);
      }
    };
    visit(start);
    return ids;
  }

  function uniqueValues(values) {
    const seen = new Set();
    const result = [];
    for (const value of values) {
      const normalized = text(value).trim();
      if (!normalized || seen.has(normalized.toLowerCase())) continue;
      seen.add(normalized.toLowerCase());
      result.push(normalized);
    }
    return result;
  }

  function filteredGoods({ ignoreColor = false } = {}) {
    if (state.catalogServerPaged) return state.catalog.goods || [];
    const needle = text(state.catalogFilter).trim().toLowerCase();
    const categoryIds = categoryDescendantIds(state.selectedCategoryId);
    return (state.catalog.goods || [])
      .filter((item) => {
        if (categoryIds && !categoryIds.has(Number(item.categoryId || 0))) return false;
        if (!ignoreColor && state.selectedColor && text(item.color).trim() !== state.selectedColor) return false;
        if (!needle) return true;
        return [item.name, item.size, item.color, item.categoryName, categoryPath(item.categoryId)]
          .some((value) => text(value).toLowerCase().includes(needle));
      })
      .sort(compareMobileGoods);
  }

  function colorOptions() {
    if (state.catalogServerPaged) return state.catalogColors || [];
    return uniqueValues(filteredGoods({ ignoreColor: true }).map((item) => item.color)).slice(0, 12);
  }

  function discountText(discount) {
    const value = Number(discount ?? 1);
    return value >= 1 ? "1" : Number(value.toFixed(2)).toString();
  }

  function actorPermissions() {
    return new Set(Array.isArray(state.actor?.permissions) ? state.actor.permissions : []);
  }

  function actorHasPermission(...ids) {
    if (state.actor?.isAdmin) return true;
    const permissions = actorPermissions();
    return ids.some((id) => permissions.has(id));
  }

  function actorCapabilities() {
    const caps = state.actor?.capabilities || {};
    if (state.actor?.type === "customer") {
      return { canOrder: true, canViewOrders: true, canViewCustomers: false, canViewCommission: true };
    }
    if (state.actor?.type === "salesRep") {
      return { canOrder: true, canViewOrders: true, canViewCustomers: true, canViewCommission: true };
    }
    if (state.actor?.type === "user") {
      return {
        canOrder: Boolean(caps.canOrder || actorHasPermission("createOrder")),
        canViewOrders: Boolean(caps.canViewOrders || actorHasPermission("orderManage", "orderMoney", "arrearsOrder")),
        canViewCustomers: Boolean(caps.canViewCustomers || actorHasPermission("customerManage", "accountDetails")),
        canViewCommission: Boolean(caps.canViewCommission || actorHasPermission("commissionStats"))
      };
    }
    return { canOrder: false, canViewOrders: false, canViewCustomers: false, canViewCommission: false };
  }

  function canOrder() {
    return actorCapabilities().canOrder;
  }

  function canViewOrders() {
    return actorCapabilities().canViewOrders;
  }

  function canViewCustomers() {
    return actorCapabilities().canViewCustomers;
  }

  function canViewCommission() {
    return actorCapabilities().canViewCommission;
  }

  function canSelectOrderCustomer() {
    return state.actor?.type !== "customer" && canOrder();
  }

  function firstAllowedView() {
    if (canOrder()) return "catalog";
    if (canViewCustomers()) return "customers";
    if (canViewOrders()) return "orders";
    if (canViewCommission()) return "commission";
    return "me";
  }

  function ensureAllowedView() {
    const view = state.view;
    if ((view === "catalog" || view === "cart") && !canOrder()) state.view = firstAllowedView();
    if (view === "customers" && !canViewCustomers()) state.view = firstAllowedView();
    if (view === "orders" && !canViewOrders()) state.view = firstAllowedView();
    if (view === "commission" && !canViewCommission()) state.view = firstAllowedView();
  }

  function roleLabel(type = state.actor?.type) {
    if (type === "salesRep") return t("roleSalesRep");
    if (type === "user") return t("roleUser");
    return t("roleCustomer");
  }

  function statusLabel(status) {
    const value = text(status).trim();
    const normalized = value.toLowerCase();
    if (value === "待付款" || normalized === "pending payment") return t("statusPending");
    if (value === "已结清" || normalized === "settled" || normalized === "paid") return t("statusPaid");
    if (value === "已完成" || normalized === "completed") return t("statusCompleted");
    return value || "-";
  }

  function paymentMethodLabel(method) {
    const value = text(method).trim();
    const normalized = value.toLowerCase();
    if (!value || normalized === "unsettled" || value === "未结算") return t("unsettled");
    return value;
  }

  function commissionLabel(label) {
    const value = text(label);
    if (value === "Effective commission") return t("effectiveCommission");
    if (value === "Pending payment") return t("pendingPayment");
    return value || "-";
  }

  function commissionEventLabel(eventType) {
    const value = text(eventType).trim();
    const labels = state.locale === "en" ? {
      earn: "Commission earned",
      monthly_delta: "Monthly tier change",
      balance_payment: "Balance used for payment",
      settlement: "Commission settled",
      adjustment: "Manual adjustment",
      reversal: "Return reversal",
      recovery: "Recovery created",
      recovery_offset: "Recovery offset from customer funds",
      recovery_offset_reversal: "Recovery restored by refund correction",
      deletion: "Deletion compensation",
      restoration: "Restoration compensation",
      customer_merge_in: "Customer merge received",
      customer_merge_out: "Customer merge transferred",
      legacy_wallet_credit: "Migrated wallet credit",
      legacy_offline_payment: "Migrated offline payment"
    } : {
      earn: "佣金赚取",
      monthly_delta: "月累计档位变动",
      balance_payment: "历史余额抵扣",
      settlement: "佣金结算",
      adjustment: "例外调整",
      reversal: "退货冲销",
      recovery: "形成追偿",
      recovery_offset: "客户资金抵消追偿",
      recovery_offset_reversal: "退款更正恢复追偿",
      deletion: "删除补偿",
      restoration: "恢复补偿",
      customer_merge_in: "客户合并转入",
      customer_merge_out: "客户合并转出",
      legacy_wallet_credit: "历史余额迁移",
      legacy_offline_payment: "历史线下结算迁移"
    };
    return labels[value] || value || "-";
  }

  function commissionRuleTypeLabel(type) {
    const value = text(type).trim();
    const labels = state.locale === "en" ? {
      product_rate: "Product rate",
      order_tier: "Order tier",
      monthly_tier: "Monthly customer tier"
    } : {
      product_rate: "商品独立比例",
      order_tier: "单笔订单阶梯",
      monthly_tier: "客户月累计阶梯"
    };
    return labels[value] || value || "-";
  }

  function currentCustomer() {
    if (state.actor?.type !== "customer") return null;
    return customerById(state.actor.id) || state.actor || null;
  }

  function maybeShowCustomerLoginReminder() {
    if (state.actor?.type !== "customer") return;
    const customer = currentCustomer();
    const arrearsAmount = Number(customer?.arrearsAmount || 0);
    const sampleQuantity = Number(customer?.unreturnedSampleQuantity || 0);
    const messages = [];
    if (arrearsAmount > 0) messages.push(t("arrearsReminderMessage", { amount: currencyMoney(arrearsAmount) }));
    if (sampleQuantity > 0) messages.push(t("sampleReminderMessage", { count: money(sampleQuantity) }));
    if (!messages.length) return;
    state.confirm = {
      title: t("customerReminderTitle"),
      message: messages.join(" "),
      confirmText: t("gotIt"),
      hideCancel: true
    };
  }

  function customerById(value) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (Number(state.selectedCustomerRecord?.id) === id) return state.selectedCustomerRecord;
    return (state.customers || []).find(customer => Number(customer.id) === id) || null;
  }

  function selectedCustomerDetailRecord() {
    return customerById(state.selectedCustomerDetailId);
  }

  function selectCustomerDetail(customer) {
    const id = Number(customer?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return clearSelectedCustomerDetail();
    if (Number(state.selectedCustomerDetailId) !== id) {
      state.customerInfoExpanded = false;
      nextMobileRequestId('customerOrders');
      nextMobileRequestId('orderDetail');
      state.orderDetail = null;
      state.customerOrders = { customerId: 0, rows: [], page: 1, total: 0, pageCount: 1, segment: 'all', loading: false, error: '' };
    }
    state.selectedCustomerDetailId = id;
    state.selectedCustomerDetail = text(customer.name);
    state.selectedCustomerRecord = customer;
  }

  function clearSelectedCustomerDetail() {
    state.customerInfoExpanded = false;
    nextMobileRequestId('customerDetail');
    nextMobileRequestId('customerDetailOrder');
    nextMobileRequestId('customerOrders');
    nextMobileRequestId('orderDetail');
    state.orderDetail = null;
    state.customerOrders = { customerId: 0, rows: [], page: 1, total: 0, pageCount: 1, segment: 'all', loading: false, error: '' };
    state.selectedCustomerDetailId = 0;
    state.selectedCustomerDetail = "";
    state.selectedCustomerRecord = null;
  }

  function ordersForCustomer(customerName) {
    return (state.orders || []).filter((order) => text(order.customer) === text(customerName));
  }

  function paymentRecordReturnDeduction(record = {}) {
    return Number(record.returnDeduction ?? record.returnDeductionAmount ?? record.refundDeduction ?? record.refundDeductionAmount ?? 0);
  }

  function paymentRecordCommissionDeduction(record = {}) {
    return Number(record.commissionDeduction ?? record.commissionDeductionAmount ?? 0);
  }

  function paymentRecordCashAmount(record = {}) {
    const explicit = record.cashAmount ?? record.actualAmount ?? record.actualPaidAmount;
    if (explicit !== undefined && explicit !== null && explicit !== "") return Math.max(0, Number(explicit || 0));
    return Math.max(0, Number(record.amount || 0) - paymentRecordReturnDeduction(record) - paymentRecordCommissionDeduction(record));
  }

  function paymentRecordTotalAmount(record = {}) {
    const explicit = Math.max(0, Number(record.amount || 0));
    const components = Math.max(0, paymentRecordCashAmount(record))
      + Math.max(0, paymentRecordReturnDeduction(record))
      + Math.max(0, paymentRecordCommissionDeduction(record));
    return Math.max(explicit, components);
  }

  function paymentRecordHasRecordedAction(record = {}) {
    return paymentRecordTotalAmount(record) > 0
      || Boolean(record.recordedAction)
      || Boolean(text(record.time).trim() || text(record.source).trim() || text(record.method).trim());
  }

  function customerMatchesSearch(customer, needle) {
    if (!needle) return true;
    return [customer.name, customer.phone, customer.address].some((value) => text(value).toLowerCase().includes(needle));
  }

  function filteredCustomers() {
    if (state.customerServerPaged) return state.customers || [];
    const needle = text(state.customerFilter).trim().toLowerCase();
    return (state.customers || []).filter((customer) => customerMatchesSearch(customer, needle));
  }

  function filteredCustomerPickerCustomers() {
    if (state.customerPickerOpen) return state.customerPickerCustomers || [];
    const needle = text(state.customerPickerFilter).trim().toLowerCase();
    return (state.customers || []).filter((customer) => customerMatchesSearch(customer, needle));
  }

  function currentCommissionRate() {
    const settings = state.catalog.settings || {};
    if (state.actor?.type === "salesRep") {
      return Number(state.actor.commissionRate || settings.salesCommissionRate || 0);
    }
    return Number(settings.customerCommissionRate || state.actor?.commissionRate || 0);
  }

  function loginSuggestionButtonsHtml() {
    const suggestions = state.loginSuggestions || [];
    if (!suggestions.length) return "";
    return suggestions.map((name) => `
      <button type="button" data-login-suggestion="${escapeHtml(name)}">${escapeHtml(name)}</button>
    `).join("");
  }

  function loginPlaceholder() {
    if (state.loginType === "salesRep") return t("salesPlaceholder");
    if (state.loginType === "user") return t("userPlaceholder");
    return t("customerPlaceholder");
  }

  function renderLogin() {
    document.querySelector("#categoryFlyouts")?.remove();
    if (!state.bindingVerified) return renderCompanyEntry();
    const brandText = text(state.publicConfig?.brandText).trim();
    const errorText = currentErrorText();
    const animateLogin = !loginHasRendered;
    app.innerHTML = `
      <main class="login-page${animateLogin ? " is-entering" : ""}">
        ${languageSwitchHtml()}
        <section class="login-hero">
          <div class="login-mark">${escapeHtml(brandText)}</div>
          <h1>${escapeHtml(t("appTitle"))}</h1>
          <p>${escapeHtml(t("appSubtitle"))}</p>
        </section>
        <section class="login-card">
          ${errorText ? `<div class="error">${escapeHtml(errorText)}</div>` : ""}
          <div class="login-company-context"><strong>${escapeHtml(companyLabel())}</strong><small>${escapeHtml(state.binding?.connectionCode || "")}</small></div>
          <div class="role-switch">
            <button type="button" data-role="customer" class="${state.loginType === "customer" ? "active" : ""}">${escapeHtml(t("customerLogin"))}</button>
            <button type="button" data-role="salesRep" class="${state.loginType === "salesRep" ? "active" : ""}">${escapeHtml(t("salesLogin"))}</button>
            <button type="button" data-role="user" class="${state.loginType === "user" ? "active" : ""}">${escapeHtml(t("userLogin"))}</button>
          </div>
          <form class="login-form" id="loginForm">
            <label class="field-label">${escapeHtml(t("accountName"))}
              <input name="account" autocomplete="username" list="loginAccountSuggestions" value="${escapeHtml(state.loginQuery)}" placeholder="${escapeHtml(loginPlaceholder())}" required>
              <datalist id="loginAccountSuggestions">
                ${(state.loginSuggestions || []).map((name) => `<option value="${escapeHtml(name)}"></option>`).join("")}
              </datalist>
              <div class="login-suggestions" id="loginSuggestionList">${loginSuggestionButtonsHtml()}</div>
            </label>
            <label class="field-label">${escapeHtml(t("password"))}
              <input name="password" type="password" autocomplete="current-password" placeholder="${escapeHtml(t("passwordPlaceholder"))}" required>
            </label>
            <button class="primary-action ${state.loading ? "is-loading" : ""}" type="submit" ${state.loading ? "disabled" : ""}>${state.loading ? escapeHtml(t("loggingIn")) : escapeHtml(t("login"))}</button>
          </form>
        </section>
      </main>`;
    loginHasRendered = true;
    bindLocaleButtons();
    app.querySelectorAll(".role-switch button").forEach((button) => {
      button.onclick = () => {
        const nextType = button.dataset.role;
        if (!nextType || nextType === state.loginType) return;
        state.loginType = nextType;
        state.loginQuery = "";
        state.loginSuggestions = [];
        setError("");
        loginSuggestRequestId += 1;
        app.querySelectorAll(".role-switch button").forEach((item) => {
          item.classList.toggle("active", item.dataset.role === nextType);
        });
        const accountInput = app.querySelector("input[name='account']");
        if (accountInput) {
          accountInput.value = "";
          accountInput.placeholder = loginPlaceholder();
          accountInput.focus({ preventScroll: true });
        }
        app.querySelector(".login-card > .error")?.remove();
        updateLoginSuggestions();
      };
    });
    bindLoginSuggestionButtons();
    const accountInput = app.querySelector("input[name='account']");
    if (accountInput) {
      accountInput.oninput = () => {
        state.loginQuery = accountInput.value;
        loadLoginSuggestions(accountInput.value).catch(() => {});
      };
      accountInput.onfocus = () => loadLoginSuggestions(accountInput.value).catch(() => {});
      loadLoginSuggestions(accountInput.value).catch(() => {});
    }
    app.querySelector("#loginForm").onsubmit = async (event) => {
      event.preventDefault();
      const form = new FormData(event.target);
      const account = text(form.get("account")).trim();
      const password = text(form.get("password"));
      resetIdentityState();
      const loginEpoch = sessionEpoch;
      state.loginQuery = account;
      state.loading = true;
      setError("");
      renderLogin();
      try {
        const result = await api("/mobile/auth/login", {
          method: "POST",
          body: {
            ...state.binding, clientVersion: 4,
            loginType: state.loginType,
            account,
            password
          }
        });
        state.token = result.token;
        state.actor = result.actor;
        state.catalog = result.catalog || { categories: [], goods: [], goodsMeta: [], customers: [], settings: {} };
        state.customers = state.catalog.customers || [];
        if (state.actor.type === "customer") selectOrderCustomer(state.actor);
        state.view = firstAllowedView();
        state.orderDetail = null;
        state.datePicker = null;
        clearSelectedCustomerDetail();
        loadCart();
        saveSession();
        if (canSelectOrderCustomer() || state.view === "customers" || state.view === "me") await refreshCustomers();
        await refreshCartGoodsMeta();
        await refreshOrdersForCurrentView();
        state.loading = false;
        setMessage("");
        replaceMobileHistory();
        if (state.actor?.type === "customer") maybeShowCustomerLoginReminder();
        render();
        if (state.confirm) pushMobileHistory();
      } catch (error) {
        if (error.stale || loginEpoch !== sessionEpoch) return;
        state.loading = false;
        setError(error);
        state.token = "";
        state.actor = null;
        renderLogin();
      }
    };
  }

  function shell(inner, options = {}) {
    const workspaceContext = companyLabel() + " · " + (state.binding?.connectionCode || "") + (state.view === "catalog" && state.selectedCategoryId ? " · " + categoryPath(state.selectedCategoryId) : "");
    const navItems = [];
    const viewMotionClass = options.animateView
      ? ` view-entering${options.kind === "forward" ? " view-entering-forward" : options.kind === "back" ? " view-entering-backward" : ""}`
      : "";
    const errorText = currentErrorText();
    if (canOrder()) {
      navItems.push(["catalog", t("navCatalog"), "catalog"]);
      navItems.push(["cart", t("navCart"), "cart"]);
    }
    if (canViewCustomers()) navItems.push(["customers", t("navCustomers"), "customers"]);
    if (canViewOrders()) navItems.push(["orders", t("navOrders"), "orders"]);
    if (canViewCommission()) navItems.push(["commission", t("navCommission"), "commission"]);
    navItems.push(["me", t("navMe"), "me"]);
    return `
      <div class="app-shell" data-layout="${isLandscape() ? "landscape" : "portrait"}" data-active-view="${escapeHtml(state.view)}">
        <header class="workspace-head"><div class="workspace-title"><small>${escapeHtml(workspaceContext)}</small>${state.view === "orders" ? "" : `<h1>${escapeHtml(t(({ catalog: "navCatalog", cart: "navCart", customers: "navCustomers", orders: "navOrders", commission: "navCommission", me: "navMe" })[state.view] || "appTitle"))}</h1>`}</div>${state.view === "catalog" ? `<button class="chosen-trigger" type="button" data-open-chosen>${icon("cart")}<span>${escapeHtml(t("chosenGoods"))}</span><b>${money(cartCount())}</b></button>` : state.view === "cart" && isLandscape() ? renderCartHeadingSummary() : state.view === "commission" && isLandscape() ? renderCommissionToolbar() : ""}</header>
        <main class="content${viewMotionClass}" data-view="${escapeHtml(state.view)}">
          ${state.view === "me" ? "" : `<div class="mobile-company-context">${escapeHtml(companyLabel())}<small>${escapeHtml(state.binding?.connectionCode || "")}</small></div>`}
          ${state.legacyCache ? `<div class="legacy-cart-notice"><span>${escapeHtml(localLabel("发现旧版购物车或待确认订单，需核对归属。", "Review ownership before restoring older cart data."))}</span><button type="button" data-review-legacy>${escapeHtml(localLabel("核对并恢复", "Review & restore"))}</button></div>` : ""}
          ${state.message ? `<div class="notice" role="status">${escapeHtml(state.message)}</div>` : ""}
          ${errorText ? `<div class="error">${escapeHtml(errorText)}</div>` : ""}
          ${pendingSubmission && !state.confirm ? `<div class="notice submission-notice" role="status"><span>${escapeHtml(pendingSubmission.requiresReconfirmation ? localLabel("价格已变化，本次尚未下单。请核对最新金额并重新确认，原提交记录会保留。", "Prices changed. No order was placed. Review the updated amount and confirm again.") : t("submissionPending"))}</span><button type="button" data-confirm-submission ${state.loading ? "disabled" : ""}>${escapeHtml(pendingSubmission.requiresReconfirmation ? localLabel("核对新价格", "Review new prices") : t("confirmSubmission"))}</button></div>` : ""}
          ${inner}
        </main>
        <nav class="bottom-nav">
          ${navItems.map(([view, label, iconName]) => `
            <button type="button" data-view="${view}" class="${state.view === view ? "active" : ""}">
              <span class="nav-icon">${icon(iconName)}</span>
              <span>${label}</span>
              ${view === "cart" && cartCount() ? `<b class="nav-badge ${pendingCartBadgeMotion ? "pulse" : ""}">${cartCount()}</b>` : ""}
            </button>
          `).join("")}
        </nav>
        ${state.customerPickerOpen ? renderCustomerPickerSheet() : ''}
        ${state.categorySheetOpen ? renderCategorySheet() : ""}
        ${renderDatePickerSheet()}
        ${renderOrderShareSheet()}
        ${renderConfirmDialog()}
      </div>`;
  }

  function scheduleMobileViewMotionCleanup(shouldAnimate, kind) {
    const content = app.querySelector(".content.view-entering");
    if (!shouldAnimate || !content) return () => {};
    const version = ++mobileViewMotionVersion;
    content.dataset.motionVersion = String(version);
    const duration = kind === "forward" ? 220 : kind === "back" ? 180 : 160;
    let timer = 0;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (timer) window.clearTimeout(timer);
      content.removeEventListener("animationend", onAnimationEnd);
      content.removeEventListener("animationcancel", onAnimationEnd);
      if (content.dataset.motionVersion !== String(version)) return;
      content.classList.remove("view-entering", "view-entering-forward", "view-entering-backward");
      delete content.dataset.motionVersion;
    };
    const onAnimationEnd = (event) => {
      if (event.target === content) cleanup();
    };
    content.addEventListener("animationend", onAnimationEnd);
    content.addEventListener("animationcancel", onAnimationEnd);
    timer = window.setTimeout(cleanup, duration + 80);
    return cleanup;
  }

  function renderConfirmDialog() {
    if (!state.confirm) return "";
    return `
      <div class="confirm-backdrop" role="presentation">
        <section class="confirm-dialog ${state.confirm.orderSubmission ? 'order-submission-confirm' : ''}" role="dialog" aria-modal="true">
          <h2>${escapeHtml(state.confirm.title || t("confirm"))}</h2>
          <p>${escapeHtml(state.confirm.message || "")}</p>
          <div class="confirm-actions ${state.confirm.hideCancel ? "single" : ""}">
            ${state.confirm.hideCancel ? "" : `<button class="confirm-cancel" id="confirmCancel" type="button">${escapeHtml(state.confirm.cancelText || t("cancel"))}</button>`}
            <button class="confirm-ok ${state.confirm.danger ? "danger" : ""}" id="confirmOk" type="button">${escapeHtml(state.confirm.confirmText || t("confirm"))}</button>
          </div>
        </section>
      </div>`;
  }

  function showConfirm(options) {
    nextMobileRequestId('confirmation');
    state.confirm = options;
    render();
    pushMobileHistory();
  }

  function closeConfirm() {
    nextMobileRequestId('confirmation');
    const confirmation = state.confirm;
    if (goBackIfCurrentLayer("confirm")) return;
    finishAfterMotion(".confirm-backdrop", () => {
      if (state.confirm !== confirmation) return;
      state.confirm = null;
      render();
      replaceCurrentMobileHistory();
    });
  }

  function renderSearchBox(id, value, placeholder, refreshId, searchButtonId = "") {
    return `
      <div class="search-box">
        ${searchButtonId ? `<button class="search-icon" id="${searchButtonId}" type="button" aria-label="${escapeHtml(t("chooseCategory"))}">${icon("search")}</button>` : `<span class="search-icon">${icon("search")}</span>`}
        <input id="${id}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}">
        ${refreshId ? `<button class="icon-button" id="${refreshId}" type="button" aria-label="${escapeHtml(t("refresh"))}">${icon("refresh")}</button>` : ""}
      </div>`;
  }

  function renderDateField(id, value, type = "date") {
    const safeValue = text(value);
    return `
      <label class="date-field ${safeValue ? "has-value" : ""}" data-placeholder="${escapeHtml(t("selectDate"))}">
        <input id="${id}" type="${type}" value="${escapeHtml(safeValue)}" placeholder="${escapeHtml(t("selectDate"))}" aria-label="${escapeHtml(t("selectDate"))}">
      </label>`;
  }

  function renderMonthTrigger(id, value) {
    const safeValue = normalizeMonthValue(value) || currentMonth();
    return `
      <button class="date-trigger month-trigger has-value" id="${id}" type="button" data-month-picker-target="${escapeHtml(id)}" aria-label="${escapeHtml(t("selectMonth"))}">
        <span>${escapeHtml(monthTitle(safeValue))}</span>
      </button>`;
  }

  function isOrderDateTarget(target) {
    return target === "orderStart" || target === "orderEnd";
  }

  function isMonthDateTarget(target) {
    return target === "commissionMonth";
  }

  function normalizeDateValue(value) {
    const raw = text(value).trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if (!match) return "";
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(year, month - 1, day);
    if (
      date.getFullYear() !== year
      || date.getMonth() !== month - 1
      || date.getDate() !== day
    ) {
      return "";
    }
    return `${year}-${pad2(month)}-${pad2(day)}`;
  }

  function parseMonthValue(value) {
    const match = /^(\d{4})-(\d{2})$/.exec(text(value).trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
    return { year, month };
  }

  function normalizeMonthValue(value) {
    const parsed = parseMonthValue(value);
    return parsed ? `${parsed.year}-${pad2(parsed.month)}` : "";
  }

  function monthFromDateValue(value) {
    const safeValue = normalizeDateValue(value);
    return safeValue ? safeValue.slice(0, 7) : currentMonth();
  }

  function addMonths(monthValue, delta) {
    const parsed = parseMonthValue(monthValue) || parseMonthValue(currentMonth());
    const date = new Date(parsed.year, parsed.month - 1 + Number(delta || 0), 1);
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
  }

  function orderDateLabelKey(target) {
    return target === "orderEnd" ? "endDate" : "startDate";
  }

  function monthTitle(monthValue) {
    const parsed = parseMonthValue(monthValue) || parseMonthValue(currentMonth());
    const date = new Date(parsed.year, parsed.month - 1, 1);
    if (state.locale === "en") {
      return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" }).format(date);
    }
    return `${parsed.year}年${parsed.month}月`;
  }

  function monthPickerLabels(year) {
    return Array.from({ length: 12 }, (_item, index) => {
      const month = index + 1;
      const value = `${year}-${pad2(month)}`;
      const label = state.locale === "en"
        ? new Intl.DateTimeFormat("en-US", { month: "short" }).format(new Date(year, index, 1))
        : `${month}月`;
      return { value, label };
    });
  }

  function weekdayLabels() {
    return state.locale === "en"
      ? ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
      : ["日", "一", "二", "三", "四", "五", "六"];
  }

  function renderOrderDateTrigger(id, value) {
    const safeValue = normalizeDateValue(value);
    const label = t(orderDateLabelKey(id));
    return `
      <button class="date-trigger ${safeValue ? "has-value" : ""}" id="${id}" type="button" data-order-date-target="${escapeHtml(id)}" aria-label="${escapeHtml(label)}">
        <span>${escapeHtml(safeValue || label)}</span>
      </button>`;
  }

  function renderDatePickerDays(monthValue) {
    const parsed = parseMonthValue(monthValue) || parseMonthValue(currentMonth());
    const selected = normalizeDateValue(state.datePicker?.selectedDate);
    const today = todayDate();
    const firstDay = new Date(parsed.year, parsed.month - 1, 1).getDay();
    const daysInMonth = new Date(parsed.year, parsed.month, 0).getDate();
    const cells = [];
    for (let index = 0; index < firstDay; index += 1) {
      cells.push(`<span class="date-picker-empty" aria-hidden="true"></span>`);
    }
    for (let day = 1; day <= daysInMonth; day += 1) {
      const value = `${parsed.year}-${pad2(parsed.month)}-${pad2(day)}`;
      const classes = [
        "date-picker-day",
        value === selected ? "selected" : "",
        value === today ? "today" : ""
      ].filter(Boolean).join(" ");
      cells.push(`
        <button class="${classes}" type="button" data-date-select="${value}" aria-pressed="${value === selected ? "true" : "false"}">
          <span>${day}</span>
        </button>`);
    }
    return cells.join("");
  }

  function renderDatePickerBodyHtml() {
    if (!state.datePicker) return "";
    return `
      <div class="date-picker-month">
        <button class="icon-button date-picker-nav prev" id="datePickerPrev" type="button" aria-label="${escapeHtml(t("prevMonth"))}">${icon("chevron")}</button>
        <strong>${escapeHtml(monthTitle(state.datePicker.draftMonth))}</strong>
        <button class="icon-button date-picker-nav" id="datePickerNext" type="button" aria-label="${escapeHtml(t("nextMonth"))}">${icon("chevron")}</button>
      </div>
      <div class="date-picker-weekdays">
        ${weekdayLabels().map((label) => `<span>${escapeHtml(label)}</span>`).join("")}
      </div>
      <div class="date-picker-grid">
        ${renderDatePickerDays(state.datePicker.draftMonth)}
      </div>
      <div class="date-picker-quick-actions">
        <button class="secondary-action" id="datePickerToday" type="button">${escapeHtml(t("today"))}</button>
        <button class="secondary-action" id="datePickerClear" type="button">${escapeHtml(t("clear"))}</button>
      </div>`;
  }

  function renderDatePickerSheet() {
    if (!state.datePicker) return "";
    if (state.datePicker.mode === "month") return renderMonthPickerSheet();
    const target = isOrderDateTarget(state.datePicker.target) ? state.datePicker.target : "orderStart";
    const targetLabel = t(orderDateLabelKey(target));
    const selected = normalizeDateValue(state.datePicker.selectedDate);
    return `
      <div class="sheet-backdrop date-picker-backdrop">
        <section class="bottom-sheet date-picker-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(t("datePickerTitle", { field: targetLabel }))}">
          <div class="sheet-actions">
            <button class="sheet-link" id="cancelDatePicker" type="button">${escapeHtml(t("cancel"))}</button>
            <strong>${escapeHtml(t("datePickerTitle", { field: targetLabel }))}</strong>
            <button class="sheet-link primary" id="confirmDatePicker" type="button" ${selected ? "" : "disabled"}>${escapeHtml(t("confirm"))}</button>
          </div>
          <div class="date-picker-body">
            ${renderDatePickerBodyHtml()}
          </div>
        </section>
      </div>`;
  }

  function renderMonthPickerBodyHtml() {
    if (!state.datePicker) return "";
    const selected = normalizeMonthValue(state.datePicker.selectedMonth) || currentMonth();
    const draft = parseMonthValue(state.datePicker.draftMonth) || parseMonthValue(selected) || parseMonthValue(currentMonth());
    const current = currentMonth();
    const months = monthPickerLabels(draft.year);
    return `
      <div class="date-picker-month">
        <button class="icon-button date-picker-nav prev" id="datePickerPrev" type="button" aria-label="${escapeHtml(t("prevYear"))}">${icon("chevron")}</button>
        <strong>${escapeHtml(String(draft.year))}</strong>
        <button class="icon-button date-picker-nav" id="datePickerNext" type="button" aria-label="${escapeHtml(t("nextYear"))}">${icon("chevron")}</button>
      </div>
      <div class="month-picker-grid">
        ${months.map((item) => {
          const classes = [
            "month-picker-option",
            item.value === selected ? "selected" : "",
            item.value === current ? "current" : ""
          ].filter(Boolean).join(" ");
          return `<button class="${classes}" type="button" data-month-select="${escapeHtml(item.value)}" aria-pressed="${item.value === selected ? "true" : "false"}">${escapeHtml(item.label)}</button>`;
        }).join("")}
      </div>
      <div class="date-picker-quick-actions">
        <button class="secondary-action" id="datePickerToday" type="button">${escapeHtml(t("thisMonth"))}</button>
        <button class="secondary-action" id="datePickerClear" type="button">${escapeHtml(t("clear"))}</button>
      </div>`;
  }

  function renderMonthPickerSheet() {
    if (!state.datePicker) return "";
    return `
      <div class="sheet-backdrop date-picker-backdrop">
        <section class="bottom-sheet date-picker-sheet month-picker-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(t("monthPickerTitle"))}">
          <div class="sheet-actions">
            <button class="sheet-link" id="cancelDatePicker" type="button">${escapeHtml(t("cancel"))}</button>
            <strong>${escapeHtml(t("monthPickerTitle"))}</strong>
            <button class="sheet-link primary" id="confirmDatePicker" type="button">${escapeHtml(t("confirm"))}</button>
          </div>
          <div class="date-picker-body month-picker-body">
            ${renderMonthPickerBodyHtml()}
          </div>
        </section>
      </div>`;
  }

  function refreshDatePickerSheet() {
    if (!state.datePicker) return;
    const body = app.querySelector(".date-picker-body");
    if (!body) {
      render();
      return;
    }
    body.innerHTML = state.datePicker.mode === "month" ? renderMonthPickerBodyHtml() : renderDatePickerBodyHtml();
    const confirm = app.querySelector("#confirmDatePicker");
    if (confirm && state.datePicker.mode !== "month") {
      confirm.disabled = !normalizeDateValue(state.datePicker.selectedDate);
    }
    bindDatePickerEvents();
  }

  function openOrderDatePicker(target) {
    if (!isOrderDateTarget(target)) return;
    const currentValue = normalizeDateValue(state[target]);
    state.datePicker = {
      target,
      draftMonth: monthFromDateValue(currentValue || todayDate()),
      selectedDate: currentValue
    };
    render();
    pushMobileHistory();
  }

  function openMonthPicker(target) {
    if (!isMonthDateTarget(target)) return;
    const currentValue = normalizeMonthValue(state[target]) || currentMonth();
    state.datePicker = {
      target,
      mode: "month",
      draftMonth: currentValue,
      selectedMonth: currentValue
    };
    render();
    pushMobileHistory();
  }

  function closeDatePicker() {
    if (goBackIfCurrentLayer("datePicker")) return;
    finishAfterMotion(".date-picker-backdrop", () => {
      state.datePicker = null;
      render();
      replaceCurrentMobileHistory();
    });
  }

  function moveDatePickerMonth(delta) {
    if (!state.datePicker) return;
    state.datePicker.draftMonth = addMonths(state.datePicker.draftMonth, state.datePicker.mode === "month" ? Number(delta || 0) * 12 : delta);
    refreshDatePickerSheet();
  }

  function selectDatePickerDate(value) {
    if (!state.datePicker) return;
    const selectedDate = normalizeDateValue(value);
    if (!selectedDate) return;
    state.datePicker.selectedDate = selectedDate;
    state.datePicker.draftMonth = monthFromDateValue(selectedDate);
    refreshDatePickerSheet();
  }

  function selectDatePickerMonth(value) {
    if (!state.datePicker || state.datePicker.mode !== "month") return;
    const selectedMonth = normalizeMonthValue(value);
    if (!selectedMonth) return;
    state.datePicker.selectedMonth = selectedMonth;
    state.datePicker.draftMonth = selectedMonth;
    refreshDatePickerSheet();
  }

  function applyDatePickerDate() {
    const picker = state.datePicker;
    if (!picker) return;
    if (picker.mode === "month" && isMonthDateTarget(picker.target)) {
      state[picker.target] = normalizeMonthValue(picker.selectedMonth) || currentMonth();
      state.datePicker = null;
      render();
      if (picker.target === "commissionMonth" && state.view === "commission") {
        refreshCommissionData().then((applied) => {
          if (applied !== false) render();
        }).catch((error) => {
          setError(error);
          render();
        });
      }
      replaceCurrentMobileHistory();
      return;
    }
    if (!isOrderDateTarget(picker.target)) return;
    const selectedDate = normalizeDateValue(picker.selectedDate);
    if (!selectedDate) return;
    state[picker.target] = selectedDate;
    state.datePicker = null;
    render();
    if (state.view === "orders") refreshOrderList();
    replaceCurrentMobileHistory();
  }

  function clearDatePickerDate() {
    const picker = state.datePicker;
    if (!picker) return;
    if (picker.mode === "month" && isMonthDateTarget(picker.target)) {
      state[picker.target] = currentMonth();
      state.datePicker = null;
      render();
      if (picker.target === "commissionMonth" && state.view === "commission") {
        refreshCommissionData().then((applied) => {
          if (applied !== false) render();
        }).catch((error) => {
          setError(error);
          render();
        });
      }
      replaceCurrentMobileHistory();
      return;
    }
    if (!isOrderDateTarget(picker.target)) return;
    state[picker.target] = "";
    state.datePicker = null;
    render();
    if (state.view === "orders") refreshOrderList();
    replaceCurrentMobileHistory();
  }

  function chooseTodayInDatePicker() {
    if (!state.datePicker) return;
    if (state.datePicker.mode === "month") {
      const month = currentMonth();
      state.datePicker.selectedMonth = month;
      state.datePicker.draftMonth = month;
      refreshDatePickerSheet();
      return;
    }
    const today = todayDate();
    state.datePicker.selectedDate = today;
    state.datePicker.draftMonth = monthFromDateValue(today);
    refreshDatePickerSheet();
  }

  function renderCatalog() {
    const searchValue = state.catalogFilter;
    return `
      <section class="purchase-screen">
        <aside class="catalog-category-rail" aria-label="${escapeHtml(t("categorySelection"))}" data-pane-scroll="categories"><h2>${escapeHtml(t("categorySelection"))}</h2>${renderCategoryRail()}</aside>
        <section class="catalog-workspace ${canSelectOrderCustomer() ? 'has-customer-context' : ''}" ${state.cartDrawerOpen && !wideLayout ? "inert" : ""}>
          ${canSelectOrderCustomer() ? `<div class="customer-order-context"><div><small>${escapeHtml(localLabel('正在为客户选货', 'Shopping for'))}</small><strong>${escapeHtml(state.selectedCustomer || localLabel('请先选择客户', 'Select a customer'))}</strong></div><button class="small-action" type="button" id="catalogCustomerPicker">${escapeHtml(state.selectedCustomer ? localLabel('更换客户', 'Change') : localLabel('选择客户','Select customer'))}</button></div>` : ''}
          <div class="catalog-controls">
            <div class="catalog-breadcrumb"><button type="button" id="openCategoryButton"><span class="category-name-scroll"><span class="category-name-track">${escapeHtml(state.selectedCategoryId ? categoryPath(state.selectedCategoryId) : t("allCategories"))}</span></span>${icon("chevron")}</button>${state.selectedCategoryId ? `<button type="button" data-clear-category aria-label="${escapeHtml(t("clearCategory"))}">${icon("close")}</button>` : ""}</div>
            ${renderSearchBox("catalogSearch", searchValue, t("searchCatalog"), "refreshCatalog", "openCategorySearch")}
          </div>
          <div id="catalogResults" data-pane-scroll="catalog">${renderCatalogResultsHtml()}</div>
        </section>
        ${isLandscape() ? `${state.cartDrawerOpen && !wideLayout ? '<div class="cart-drawer-shade" data-close-chosen></div>' : ""}<aside class="catalog-cart ${state.cartDrawerOpen ? "is-open" : ""}" ${state.cartDrawerOpen && !wideLayout ? 'role="dialog" aria-modal="true" aria-label="' + escapeHtml(t("chosenGoods")) + '"' : 'aria-label="' + escapeHtml(t("chosenGoods")) + '"'}><header class="panel-heading"><h2>${escapeHtml(t("chosenGoods"))}</h2><button type="button" data-close-chosen aria-label="${escapeHtml(t("closePanel"))}">${icon("close")}</button></header>${renderCart()}</aside>` : ""}
      </section>`;
  }

  function categoryButton(category, root = false) {
    const id = Number(category.id), hasChildren = (categoriesByParent().get(id) || []).length > 0;
    const selected = state.selectedCategoryId === id || categoryAncestorIds(state.selectedCategoryId).includes(id);
    return '<div class="category-rail-row ' + (selected ? "selected" : "") + '"><button type="button" data-rail-category="' + id + '"'
      + (hasChildren ? ' aria-expanded="' + state.categoryFlyoutPath.includes(id) + '"' : '')
      + '><span class="category-name-scroll"><span class="category-name-track">' + escapeHtml(category.name) + '</span></span>' + (hasChildren ? icon("chevron") : "") + '</button></div>';
  }

  function renderCategoryRail() {
    return '<div class="category-rail-row ' + (state.selectedCategoryId ? "" : "selected") + '"><button type="button" data-rail-category="0">' + escapeHtml(t("allCategories")) + '</button></div>'
      + (categoriesByParent().get(0) || []).map((category) => categoryButton(category, true)).join("");
  }

  async function selectCatalogCategory(id) {
    state.selectedCategoryId = id;
    state.expandedCategoryIds = [...new Set([...state.expandedCategoryIds, ...categoryAncestorIds(id), id])];
    state.categoryFlyoutPath = id > 0 && (categoriesByParent().get(id) || []).length ? [...categoryAncestorIds(id), id] : [];
    const epoch = sessionEpoch;
    render();
    try { await refreshCatalogGoodsPage(); } catch (error) { if (!error.stale) setError(error); }
    if (epoch !== sessionEpoch || state.selectedCategoryId !== id) return;
    render(); replaceCurrentMobileHistory();
  }

  function updateCategoryNameMarquees(root = app) {
    root.querySelectorAll(".category-name-scroll").forEach((viewport) => {
      const track = viewport.querySelector(".category-name-track");
      if (!track) return;
      viewport.classList.remove("is-overflowing");
      track.style.removeProperty("--category-marquee-distance");
      track.style.removeProperty("--category-marquee-duration");
      const distance = track.scrollWidth - viewport.clientWidth;
      if (distance <= 2) return;
      track.style.setProperty("--category-marquee-distance", `${distance}px`);
      track.style.setProperty("--category-marquee-duration", `${Math.max(18, Math.min(42, 16 + distance / 18))}s`);
      viewport.classList.add("is-overflowing");
    });
  }

  function renderCategoryFlyouts() {
    document.querySelector("#categoryFlyouts")?.remove();
    if (!isLandscape() || state.view !== "catalog" || !state.categoryFlyoutPath.length || state.cartDrawerOpen || !state.actor) return;
    const rail = app.querySelector(".catalog-category-rail");
    if (!rail) return;
    const map = categoriesByParent(), pathIds = state.categoryFlyoutPath;
    const box = document.createElement("div");
    box.id = "categoryFlyouts"; box.className = "category-flyout-layer";
    box.setAttribute("aria-label", localLabel("逐级商品分类", "Product subcategories"));
    box.innerHTML = pathIds.map((id) => {
      const parent = (state.catalog.categories || []).find((row) => Number(row.id) === id);
      return '<section class="category-flyout-column"><h3><span class="category-name-scroll"><span class="category-name-track">' + escapeHtml(parent?.name || "") + '</span></span></h3>'
        + (map.get(id) || []).map((child) => categoryButton(child)).join("") + '</section>';
    }).join("");
    document.body.append(box);
    const railRect = rail.getBoundingClientRect();
    const anchor = rail.querySelector('[data-rail-category="' + pathIds[0] + '"]')?.getBoundingClientRect() || railRect;
    const left = Math.min(railRect.right + 1, window.innerWidth - 172);
    const top = Math.min(Math.max(64, anchor.top), Math.max(64, window.innerHeight - 170));
    box.style.left = left + "px"; box.style.top = top + "px";
    box.style.maxWidth = Math.max(160, window.innerWidth - left - 10) + "px";
    box.style.height = Math.max(100, window.innerHeight - top - 12) + "px";
    box.querySelectorAll("[data-rail-category]").forEach((button) => { button.onclick = () => selectCatalogCategory(Number(button.dataset.railCategory)); });
    box.scrollLeft = box.scrollWidth;
    updateCategoryNameMarquees(box);
  }

  function renderCatalogResultsHtml() {
    const goods = filteredGoods();
    const colors = colorOptions();
    const total = state.catalogServerPaged ? Number(state.catalogTotal || goods.length) : goods.length;
    const moreButton = state.catalogServerPaged && state.catalogHasMore
      ? `<button class="secondary-action mobile-load-more" id="loadMoreCatalogGoods" type="button" ${state.catalogListLoading ? "disabled" : ""}>${escapeHtml(mobileWindowNextLabel('catalog', t("loadMoreGoods")))}</button>`
      : "";
    return `
      <div class="filter-row color-row">
        <button class="filter-chip ${!state.selectedColor ? "active" : ""}" type="button" data-color-chip="">${escapeHtml(t("all"))}</button>
        ${colors.map((color) => `
          <button class="filter-chip ${state.selectedColor === color ? "active" : ""}" type="button" data-color-chip="${escapeHtml(color)}">
            ${escapeHtml(color)}
          </button>
        `).join("")}
      </div>
      <div class="catalog-results-toolbar"><div class="catalog-count">${escapeHtml(t("itemsCount", { count: total }))}</div><div class="catalog-view-switch" role="group" aria-label="${escapeHtml(localLabel("选购视图", "Shopping view"))}"><button type="button" data-catalog-view="list" aria-pressed="${state.productView === "list"}">${escapeHtml(localLabel("列表", "List"))}</button><button type="button" data-catalog-view="cards" aria-pressed="${state.productView === "cards"}">${escapeHtml(localLabel("卡片", "Cards"))}</button></div></div>
      ${mobileWindowPrevious('catalog', 'loadPreviousCatalogGoods', state.catalogListLoading)}
      <div class="goods-list" data-view-mode="${state.productView}">
        ${state.productView === "list" ? `<div class="goods-list-heading" aria-hidden="true"><span>${escapeHtml(localLabel("商品", "Product"))}</span><span>${escapeHtml(t("color"))}</span><span>${escapeHtml(t("size"))}</span><span>${escapeHtml(localLabel("价格", "Price"))}</span><span>${escapeHtml(t("stock"))}</span><span>${escapeHtml(localLabel("操作", "Action"))}</span></div>` : ""}
        ${goods.length ? goods.map((goodsItem) => renderGoodsCard(goodsItem)).join("") : `<div class="empty">${escapeHtml(t("emptyGoods"))}</div>`}
      </div>
      ${moreButton}`;
  }

  function renderGoodsCard(goods) {
    goods = goodsById(goods.id) || goods;
    const inCart = cartQuantity(goods.id), stock = Number(goods.stock || 0), disabled = stock <= 0;
    const warningStock = Number(goods.warn || 0);
    const stockClass = stock <= 0 ? "stock-empty" : stock <= warningStock ? "stock-low" : "stock-ok";
    const originalPrice = Number(goods.originalPrice ?? goods.price);
    const picker = inCart ? '<div class="goods-quantity-control"><button type="button" data-catalog-minus="' + goods.id + '" aria-label="' + escapeHtml(localLabel("减少数量", "Decrease quantity")) + '">−</button><output>' + inCart + '</output><button type="button" data-add="' + goods.id + '" ' + (inCart >= stock ? "disabled" : "") + ' aria-label="' + escapeHtml(t("addToCart")) + '">＋</button></div>'
      : '<button class="cart-add" type="button" data-add="' + goods.id + '" ' + (disabled ? "disabled" : "") + ' aria-label="' + escapeHtml(t("addToCart")) + '">' + icon("cart") + '<span>' + escapeHtml(disabled ? t("outOfStock") : localLabel("添加", "Add")) + '</span></button>';
    return '<article class="goods-card goods-purchase-item ' + (state.productView === "list" ? "goods-row " : "goods-tile ") + (disabled ? "is-disabled" : "") + '" data-mobile-row="goods:' + goods.id + '">'
      + '<div class="goods-info"><h2>' + escapeHtml(goodsDisplayName(goods)) + '</h2><span class="goods-color">' + escapeHtml(goods.color || "—") + '</span></div>'
      + '<div class="goods-size"><small>' + escapeHtml(t("size")) + '</small><strong>' + escapeHtml(goods.size || "—") + '</strong></div>'
      + '<div class="goods-pricing">'
      + '<small class="goods-original-price"><span>' + escapeHtml(localLabel("原价", "List")) + '</span> <del>' + escapeHtml(currencyMoney(originalPrice)) + '</del></small>'
      + '<small class="goods-discount"><span>' + escapeHtml(t("discount")) + '</span> ' + escapeHtml(discountText(goods.discount)) + '</small>'
      + '<strong class="price"><span>' + escapeHtml(localLabel("现价", "Now")) + '</span> ' + escapeHtml(currencyMoney(goods.price)) + '</strong></div>'
      + '<div class="goods-stock ' + stockClass + '"><small>' + escapeHtml(t("stock")) + '</small><span>' + (stock > 0 ? money(stock) : escapeHtml(t("outOfStock"))) + '</span></div>'
      + '<div class="goods-picker">' + picker + '</div></article>';
  }

  function bindCatalogResultEvents(root = app) {
    bindMobileWindowPrevious(root, 'loadPreviousCatalogGoods', () => state.catalogListLoading, refreshCatalogGoodsPage);
    root.querySelectorAll("[data-catalog-view]").forEach((button) => { button.onclick = () => { state.productView = button.dataset.catalogView === "cards" ? "cards" : "list"; localStorage.setItem("businessManagerMobileProductView", state.productView); refreshCatalogResults(); }; });
    root.querySelectorAll("[data-catalog-minus]").forEach((button) => { button.onclick = () => { const id = Number(button.dataset.catalogMinus), quantity = cartQuantity(id) - 1; if (quantity <= 0) { removeCart(id); render(); } else updateCart(id, quantity); }; });
    root.querySelectorAll("[data-color-chip]").forEach((button) => {
      button.onclick = () => {
        state.selectedColor = button.dataset.colorChip || "";
        refreshCatalogGoodsPage().catch((error) => {
          setError(error);
          render();
        });
      };
    });
    root.querySelectorAll("[data-add]").forEach((button) => {
      button.onclick = () => addToCart(Number(button.dataset.add));
    });
    const loadMore = root.querySelector("#loadMoreCatalogGoods");
    if (loadMore) {
      loadMore.onclick = async () => {
        if (state.catalogListLoading || !state.catalogHasMore) return;
        try {
          await mobilePagingFeedback(loadMore, () => refreshCatalogGoodsPage({ append: true }));
        } catch (error) {
          setError(error);
          render();
        }
      };
    }
  }

  function refreshCatalogResults() {
    const container = app.querySelector("#catalogResults");
    if (!container) return;
    container.innerHTML = renderCatalogResultsHtml();
    bindCatalogResultEvents(container);
  }

  function renderCategorySheet() {
    return `
      <div class="sheet-backdrop">
        <section class="bottom-sheet" role="dialog" aria-modal="true">
          <div class="sheet-actions">
            <button class="sheet-link" id="cancelCategorySheet" type="button">${escapeHtml(t("cancel"))}</button>
            <strong>${escapeHtml(t("productTree"))}</strong>
            <button class="sheet-link primary" id="confirmCategorySheet" type="button">${escapeHtml(t("confirm"))}</button>
          </div>
          <div class="category-tree">${renderCategoryTreeHtml()}</div>
        </section>
      </div>`;
  }

  function renderCategoryTreeHtml() {
    return `
      <button class="category-tree-row ${Number(state.categoryDraftId || 0) === 0 ? "selected" : ""}" type="button" data-category-select="0">
        <span class="tree-caret"></span>
        <span>${escapeHtml(t("all"))}</span>
        <span class="tree-check"></span>
      </button>
      ${renderCategoryNodes(0, 0)}`;
  }

  function paintCategoryTree() {
    const tree = app.querySelector(".category-tree");
    if (!tree) return;
    const scrollTop = tree.scrollTop;
    const selectedId = Number(state.categoryDraftId || 0);
    tree.innerHTML = renderCategoryTreeHtml();
    tree.scrollTop = scrollTop;
    tree.querySelector(`[data-category-select="${selectedId}"]`)?.focus({ preventScroll: true });
    tree.scrollTop = scrollTop;
    bindCategorySheetEvents();
  }

  function renderCategoryNodes(parentId, depth) {
    const map = categoriesByParent();
    const expanded = new Set(state.expandedCategoryIds || []);
    return (map.get(Number(parentId)) || []).map((category) => {
      const children = map.get(Number(category.id)) || [];
      const isExpanded = expanded.has(Number(category.id));
      const isSelected = Number(state.categoryDraftId || 0) === Number(category.id);
      const depthLevel = Math.min(Math.max(Number(depth || 0), 0), 6);
      return `
        <button class="category-tree-row ${isSelected ? "selected" : ""}" type="button" data-category-select="${category.id}" data-depth="${depthLevel}" data-has-children="${children.length ? "1" : "0"}">
          <span class="tree-caret ${isExpanded ? "expanded" : ""}">${children.length ? icon("chevron") : ""}</span>
          <span>${escapeHtml(category.name)}</span>
          <span class="tree-check"></span>
        </button>
        ${children.length && isExpanded ? renderCategoryNodes(category.id, depth + 1) : ""}
      `;
    }).join("");
  }

  function renderCustomerPicker() {
    if (!canSelectOrderCustomer()) return "";
    const current = text(state.selectedCustomer).trim();
    return `
      <section class="form-card customer-picker-card">
        <div class="field-label customer-picker-field-title">${escapeHtml(t("orderCustomer"))}</div>
        <button class="customer-picker-trigger" id="openCustomerPicker" type="button" aria-haspopup="dialog" aria-expanded="${state.customerPickerOpen ? "true" : "false"}">
          <span class="customer-picker-value${current ? "" : " placeholder"}">${escapeHtml(current || t("customerPickerPlaceholder"))}</span>
          <span class="customer-picker-arrow">${icon("chevron")}</span>
        </button>
      </section>`;
  }

  function renderCustomerPickerListHtml(customers = filteredCustomerPickerCustomers()) {
    if (!customers.length) {
      return `<div class="empty customer-picker-empty">${escapeHtml(t("customerPickerEmpty"))}</div>`;
    }
    return customers.map((customer) => {
      const selected = Number(customer.id) === Number(state.selectedCustomerId);
      const meta = [customer.phone, customer.address].map((value) => text(value).trim()).filter(Boolean).join(" · ");
      return `
        <button type="button" class="customer-picker-row${selected ? " selected" : ""}" role="option" aria-selected="${selected ? "true" : "false"}" title="${escapeHtml(customer.name)}" data-customer-id="${Number(customer.id)}" data-customer-select="${escapeHtml(customer.name)}">
          <div class="customer-picker-copy">
            <strong class="customer-picker-name">${escapeHtml(customer.name)}</strong>
            ${meta ? `<span class="customer-picker-meta">${escapeHtml(meta)}</span>` : ""}
          </div>
          <span class="customer-picker-check" aria-hidden="true"></span>
        </button>`;
    }).join("");
  }

  function renderCustomerPickerSheet() {
    const customers = filteredCustomerPickerCustomers();
    const total = Number(state.customerPickerTotal || customers.length);
    const moreButton = state.customerPickerHasMore
      ? `<button class="secondary-action mobile-load-more" id="loadMoreCustomerPicker" type="button" ${state.customerPickerLoading ? "disabled" : ""}>${escapeHtml(mobileWindowNextLabel('customerPicker', t("loadMoreCustomers")))}</button>`
      : "";
    return `
      <div class="sheet-backdrop customer-picker-backdrop">
        <section class="bottom-sheet customer-picker-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(t("customerPickerTitle"))}">
          <div class="sheet-actions">
            <button class="sheet-link" id="cancelCustomerPicker" type="button">${escapeHtml(t("cancel"))}</button>
            <strong>${escapeHtml(t("customerPickerTitle"))}</strong>
            <span class="sheet-link primary sheet-spacer" aria-hidden="true"></span>
          </div>
          <div class="customer-picker-body">
            <div class="search-box customer-picker-search">
              <span class="search-icon">${icon("search")}</span>
              <input id="customerPickerSearch" type="search" inputmode="search" autocomplete="off" value="${escapeHtml(state.customerPickerFilter || "")}" placeholder="${escapeHtml(t("customerPickerSearch"))}" aria-label="${escapeHtml(t("customerPickerSearch"))}">
            </div>
            <div class="customer-picker-count">${escapeHtml(t("customersCount", { count: total }))}</div>
            <div class="customer-picker-window">${mobileWindowPrevious('customerPicker', 'loadPreviousCustomerPicker', state.customerPickerLoading)}</div>
            <div class="customer-picker-list" role="listbox" aria-label="${escapeHtml(t("customerPickerTitle"))}">
              ${renderCustomerPickerListHtml(customers)}
            </div>
            ${moreButton}
          </div>
        </section>
      </div>`;
  }

  function renderCartTotal({ heading = false } = {}) {
    const purchasable = purchasableCartLines();
    const disabled = state.loading || cartHasInvalidQuantity() || !purchasable.length || (canSelectOrderCustomer() && !state.selectedCustomer);
    return `<div class="cart-total">
      <div class="cart-total-stats">
        <span>${heading ? `${money(purchasable.length)} ${escapeHtml(localLabel("种规格", "types"))} · ` : ""}${escapeHtml(t("totalQty"))}: <strong>${money(cartCount())}</strong></span>
        <span>${escapeHtml(t("totalAmount"))}</span>
        <strong>${escapeHtml(currencyMoney(cartTotal()))}</strong>
      </div>
      <button class="primary-action ${state.loading ? "is-loading" : ""}" id="submitOrder" type="button" ${disabled ? "disabled" : ""}>${state.loading ? escapeHtml(t("submitting")) : escapeHtml(t("submitOrder"))}</button>
    </div>`;
  }

  function renderCartHeadingSummary() {
    const customer = text(state.actor?.type === "customer" ? state.actor.name || state.actor.displayName : state.selectedCustomer);
    return `<div class="cart-heading-summary" aria-label="${escapeHtml(t("checkoutSummary"))}">
      ${canSelectOrderCustomer() ? renderCustomerPicker() : `<div class="cart-heading-customer"><small>${escapeHtml(t("orderCustomer"))}</small><strong title="${escapeHtml(customer)}">${escapeHtml(customer)}</strong></div>`}
      ${renderCartTotal({heading:true})}
    </div>`;
  }

  function renderCart() {
    const lines = cartDisplayLines();
    const purchasable = lines.filter((item) => item.available && !item.invalidQuantity && Number(item.quantity || 0) > 0);
    const hasCustomerPicker = canSelectOrderCustomer();
    const headingCheckout = isLandscape() && state.view === "cart";
    return `
      <section class="cart-screen ${hasCustomerPicker ? "has-customer-picker" : ""}">
        <div class="cart-lines" data-pane-scroll="cart-lines">
          ${lines.length ? lines.map((item) => renderCartLine(item)).join("") : `<div class="empty">${escapeHtml(t("cartEmpty"))}</div>`}
        </div>
        ${headingCheckout ? "" : `<aside class="checkout-panel">
        <div class="checkout-context"><h2>${escapeHtml(t("checkoutSummary"))}</h2><p>${escapeHtml(state.actor?.type === "customer" ? state.actor.name || state.actor.displayName || "" : state.selectedCustomer || t("customerPickerPlaceholder"))}</p><div><span>${escapeHtml(t("goodsKinds"))}</span><strong>${purchasable.length}</strong></div></div>
        ${renderCustomerPicker()}
        ${renderCartTotal()}
        </aside>`}
      </section>
      `;
  }

  function renderCartLine(item) {
    const { line, goods, snapshot, available, quantity, quantityText, stock } = item;
    const title = snapshot.name || (goods ? goodsDisplayName(goods) : t("unavailableLine"));
    const color = snapshot.color || "-";
    const size = snapshot.size || "-";
    const originalPrice = Number(snapshot.originalPrice ?? snapshot.price ?? 0);
    const price = Number(snapshot.price || 0);
    const lineAmount = available ? price * Number(quantity || 0) : 0;
    const motionClass = pendingCartLineMotionId === String(line.goodsId || "") ? " cart-line-motion" : "";
    return `
      <article class="cart-line ${available ? "" : "is-unavailable"}${motionClass}" data-mobile-row="cart:${line.goodsId}">
        <h2>${escapeHtml(title)}</h2>
        <div class="line-meta">
          <span class="cart-color">${escapeHtml(t("color"))}: <strong>${escapeHtml(color)}</strong></span>
          <span class="cart-size">${escapeHtml(t("size"))}: <strong>${escapeHtml(size)}</strong></span>
          <span class="cart-original-price">${escapeHtml(t("price"))}: <strong>${escapeHtml(currencyMoney(originalPrice))}</strong></span>
          <span class="cart-discount">${escapeHtml(t("discount"))}: <strong>${escapeHtml(discountDisplay(snapshot))}</strong></span>
          <span class="cart-sale-price">${escapeHtml(t("discountPrice"))}: <strong class="price">${escapeHtml(currencyMoney(price))}</strong></span>
        </div>
        <div class="cart-line-bottom">
          <strong class="line-total">${escapeHtml(currencyMoney(lineAmount))}</strong>
          <div class="qty-row">
            <button class="stepper" type="button" data-dec="${line.goodsId}" ${available ? "" : "disabled"} aria-label="${escapeHtml(t("decrease"))}">${icon("minus")}</button>
            <input data-qty="${line.goodsId}" type="number" min="0" max="${available ? Number(stock || 0) : "0"}" value="${escapeHtml(available ? quantityText : "0")}" ${available ? "" : "disabled"}>
            <button class="stepper" type="button" data-inc="${line.goodsId}" ${available ? "" : "disabled"} aria-label="${escapeHtml(t("increase"))}">${icon("plus")}</button>
            <button class="remove-line" type="button" data-remove="${line.goodsId}" aria-label="${escapeHtml(t("remove"))}">${icon("close")}</button>
          </div>
        </div>
      </article>`;
  }

  function renderCustomers() {
    if (!canViewCustomers()) return renderMe();
    if (state.orderDetail && !isLandscape()) return renderOrderDetail(state.orderDetail);
    const selected = selectedCustomerDetailRecord();
    if (selected && !isLandscape()) return renderCustomerDetail(selected);
    const customers = filteredCustomers();
    const list = `
      <section class="customers-screen list-pane" data-pane-scroll="customer-list" data-page-level="1">
        <div id="customerOverview">${renderCustomerOverview()}</div>
        ${renderSearchBox("customerSearch", state.customerFilter || "", t("customerSearch"), "refreshCustomers")}
        <div class="customer-controls"><div class="customer-filters" aria-label="${escapeHtml(localLabel('客户筛选', 'Customer filters'))}">
          ${[['all',localLabel('全部','All')],['arrears',localLabel('有欠款','With debt')],['purchased',localLabel('已购买','Purchased')]].map(([key,label]) => `<button type="button" data-customer-segment="${key}" aria-pressed="${state.customerSegment === key}" class="${state.customerSegment === key ? 'active' : ''}">${escapeHtml(label)}</button>`).join('')}
        </div>${renderCustomerSortMenu()}</div>
        <div id="customerResults">${renderCustomerListHtml(customers)}</div>
      </section>`;
    return isLandscape() ? `<section class="list-detail-workspace ${state.orderDetail || selected ? "has-detail" : "no-detail"}">${list}<aside class="detail-pane" data-pane-scroll="customer-detail">${state.orderDetail ? renderOrderDetail(state.orderDetail) : selected ? renderCustomerDetail(selected) : `<div class="detail-placeholder">${icon("customers")}<p>${escapeHtml(t("selectCustomerHint"))}</p></div>`}</aside></section>` : list;
  }

  function renderCustomerOverview() {
    const summary = state.customerSummary || {};
    const debt = summary.multipleCurrencies ? localLabel('多币种，请分别查看', 'Multiple currencies')
      : summary.arrearsAmount == null ? localLabel('待核对', 'Review required') : currencyMoneyFor(summary.arrearsAmount, summary.currencyCode);
    return `<div class="customer-overview"><div><span>${escapeHtml(localLabel('客户', 'Customers'))}</span><strong>${Number(summary.total || 0)}</strong></div><div><span>${escapeHtml(localLabel('欠款客户', 'With debt'))}</span><strong>${summary.owingCustomers === undefined ? '—' : Number(summary.owingCustomers)}</strong></div><div class="customer-overview-debt"><span>${escapeHtml(localLabel('欠款合计', 'Total debt'))}</span><strong>${escapeHtml(debt)}</strong></div></div>`;
  }

  function renderCustomerSortMenu() {
    const choices=[['name',localLabel('姓名','Name'),localLabel('按姓名','Name')],['arrears',localLabel('欠款优先','Debt'),localLabel('欠款优先','Highest debt')],['purchased',localLabel('购买次数','Orders'),localLabel('购买次数优先','Most purchases')]];
    const selected=choices.find(([key])=>key===state.customerSort) || choices[0];
    return `<details class="customer-sort-menu"><summary aria-label="${escapeHtml(localLabel('排序：','Sort: ') + selected[2])}"><span>${escapeHtml(selected[1])}</span>${icon('chevron')}</summary><div class="customer-sort-options" aria-label="${escapeHtml(localLabel('客户排序','Customer sort'))}">${choices.map(([key,label,optionLabel])=>`<button type="button" data-customer-sort="${key}" aria-pressed="${state.customerSort===key}" class="${state.customerSort===key?'active':''}">${escapeHtml(optionLabel)}</button>`).join('')}</div></details>`;
  }

  function renderMobileDetailToolbar(id, title, backLabel, level) {
    return `<header class="mobile-detail-toolbar" data-page-level="${level}"><button class="back-button" id="${id}" type="button">${icon('chevron')}<span>${escapeHtml(backLabel)}</span></button><strong>${escapeHtml(title)}</strong></header>`;
  }

  function renderCustomerListHtml(customers = filteredCustomers()) {
    const total = state.customerServerPaged ? Number(state.customerTotal || customers.length) : customers.length;
    const moreButton = state.customerServerPaged && state.customerHasMore
      ? `<button class="secondary-action mobile-load-more" id="loadMoreCustomers" type="button" ${state.customerListLoading ? "disabled" : ""}>${escapeHtml(mobileWindowNextLabel('customers', t("loadMoreCustomers")))}</button>`
      : "";
    return `
      <div class="catalog-count">${escapeHtml(t("customersCount", { count: total }))}</div>
      ${mobileWindowPrevious('customers', 'loadPreviousCustomers', state.customerListLoading)}
      <div class="customer-list">
        ${customers.length ? customers.map((customer) => renderCustomerCard(customer)).join("") : `<div class="empty">${escapeHtml(t("noCustomers"))}</div>`}
      </div>
      ${moreButton}`;
  }

  function renderCustomerCard(customer) {
    return `
      <article class="customer-card ${Number(state.selectedCustomerDetailId) === Number(customer.id) ? "is-selected" : ""}" data-mobile-row="customer:${Number(customer.id)}">
        <div class="customer-card-head">
          <strong>${escapeHtml(customer.name)}</strong>
          <button class="small-action" type="button" data-customer-id="${Number(customer.id)}" data-customer-detail="${escapeHtml(customer.name)}">${escapeHtml(t("detail"))}</button>
        </div>
        <p class="customer-contact-line">${escapeHtml(customer.phone || localLabel('未填写电话', 'No phone number'))}</p>
        <div class="customer-card-bottom"><div class="customer-card-metrics"><div><span>${escapeHtml(t('customerArrears'))}</span><strong class="${Number(customer.arrearsAmount || 0) > 0 ? 'red' : ''}">${escapeHtml(currencyMoneyFor(customer.arrearsAmount || 0, customer.currencyCode))}</strong></div><div><span>${escapeHtml(localLabel('购买','Purchases'))}</span><strong>${Number(customer.orderCount || 0)}</strong></div></div>
        ${canOrder() ? `<button type="button" class="customer-order-button" data-order-customer-id="${Number(customer.id)}" aria-label="${escapeHtml(t('orderForCustomer') + ' · ' + customer.name)}">${icon('plus')}${escapeHtml(localLabel('下单','Order'))}</button>` : ''}</div>
      </article>`;
  }

  function bindCustomerResultEvents(root = app) {
    root.querySelectorAll('[data-order-customer-id]').forEach(button => { button.onclick = () => selectOrderForCustomerId(Number(button.dataset.orderCustomerId)); });
    root.querySelectorAll("[data-customer-detail]").forEach((button) => {
      button.onclick = async () => {
        const customerId = Number(button.dataset.customerId), epoch = sessionEpoch, view = state.view;
        const requestId = nextMobileRequestId('customerDetail');
        const selectedId = Number(state.selectedCustomerDetailId || 0);
        const isCurrent = () => epoch === sessionEpoch && isLatestMobileRequest('customerDetail', requestId)
          && state.view === view && view === 'customers' && Number(state.selectedCustomerDetailId || 0) === selectedId;
        try {
          if (!Number.isSafeInteger(customerId) || customerId <= 0) throw new Error(localLabel('客户标识已失效，请刷新后重试。', 'Refresh the customer list and try again.'));
          const result = await api(`/mobile/customers?customerId=${encodeURIComponent(customerId)}&page=1&pageSize=1`);
          if (!isCurrent()) return;
          const customer = (result.customers || []).find(row => Number(row.id) === customerId);
          if (!customer) {
            if (Number(state.selectedCustomerDetailId) === customerId) clearSelectedCustomerDetail();
            setError(localLabel('客户已变化或无权访问，请刷新后重试。', 'The customer is unavailable. Refresh and try again.'));
            render();
            return;
          }
          selectCustomerDetail(customer);
          render(); pushMobileHistory();
        } catch (error) { if (!error.stale && isCurrent()) { setError(error); render(); } }
      };
    });
  }

  function refreshCustomerList() {
    refreshCustomerPage();
  }

  function bindCustomerPagingEvents(root = app) {
    bindMobileWindowPrevious(root, 'loadPreviousCustomers', () => state.customerListLoading, refreshCustomers, paintCustomerList);
    const loadMore = root.querySelector("#loadMoreCustomers");
    if (!loadMore) return;
    loadMore.onclick = async () => {
      if (state.customerListLoading || !state.customerHasMore) return;
      try {
        const applied = await mobilePagingFeedback(loadMore, () => refreshCustomers({ append: true }));
        if (applied !== false) paintCustomerList();
      } catch (error) {
        setError(error);
        render();
      }
    };
  }

  function renderCustomerDetail(customer) {
    return `
      <section class="customers-screen customer-detail-screen" data-page-level="2">
        ${renderMobileDetailToolbar('backCustomers',localLabel('客户详情','Customer details'),t('navCustomers'),2)}
        <article class="detail-card customer-profile">
          <div class="customer-profile-heading"><h2>${escapeHtml(customer.name)}</h2>${canOrder() ? `<button class="primary-action" id="orderForCustomer" type="button">${icon('plus')}<span>${escapeHtml(localLabel('为客户下单','New order'))}</span></button>` : ''}</div>
          <div class="customer-finance-summary"><div class="customer-detail-debt"><span>${escapeHtml(t('customerArrears'))}</span><strong class="${Number(customer.arrearsAmount || 0)>0 ? 'red' : ''}">${escapeHtml(currencyMoneyFor(customer.arrearsAmount || 0,customer.currencyCode))}</strong></div><div class="customer-purchase-count"><span>${escapeHtml(localLabel('购买次数','Purchases'))}</span><strong>${Number(customer.orderCount || 0)}</strong></div></div>
          <div class="customer-detail-metrics"><div><span>${escapeHtml(localLabel('购货应付', 'Purchase payable'))}</span><strong>${customer.purchaseAmount === undefined ? '—' : escapeHtml(currencyMoneyFor(customer.purchaseAmount,customer.currencyCode))}</strong></div><div><span>${escapeHtml(localLabel('已结算', 'Settled'))}</span><strong>${customer.settlementAmount === undefined ? '—' : escapeHtml(currencyMoneyFor(customer.settlementAmount,customer.currencyCode))}</strong></div></div>
          <p class="customer-stat-note">${escapeHtml(localLabel('仅统计已办理收款的订单', 'Orders with a recorded collection'))}</p>
          <details class="customer-info" ${state.customerInfoExpanded ? 'open' : ''}><summary><span>${escapeHtml(localLabel('联系方式与资料','Contact & information'))}</span>${icon('chevron')}</summary>
          <dl class="order-fields">
            <div><dt>${escapeHtml(t("phone"))}</dt><dd>${safeCustomerPhone(customer.phone)}</dd></div>
            <div><dt>${escapeHtml(t("address"))}</dt><dd>${escapeHtml(customer.address || "-")}</dd></div>
            <div><dt>${escapeHtml(t('salesRep'))}</dt><dd>${escapeHtml(customer.salesRep || '-')}</dd></div>
            <div><dt>${escapeHtml(t("unreturnedSampleQuantity"))}</dt><dd>${escapeHtml(sampleQuantityText(customer.unreturnedSampleQuantity || 0))}</dd></div>
            <div><dt>${escapeHtml(t("lastOrderDate"))}</dt><dd>${escapeHtml(customer.lastOrderDate || "-")}</dd></div>
          </dl>
          <p class="customer-stat-note">${escapeHtml(localLabel('待收款订单在下方单独查看，不计入购买与欠款统计。','Pending orders are listed separately and excluded from purchase and debt totals.'))}</p></details>
        </article>
        ${canViewOrders() ? `
          <section class="customer-history"><div class="customer-history-heading"><h3>${escapeHtml(localLabel('客户订单', 'Customer orders'))}</h3><button class="icon-button" type="button" data-refresh-customer-orders aria-label="${escapeHtml(t('refresh'))}">${icon('refresh')}</button></div>
          <div class="customer-filters">${[['all',localLabel('全部订单','All orders')],['arrears',localLabel('欠款订单','With debt')],['pending',localLabel('待收款','Pending')]].map(([key,label])=>`<button type="button" data-customer-order-segment="${key}" aria-pressed="${state.customerOrders.segment === key}" class="${state.customerOrders.segment === key ? 'active' : ''}">${escapeHtml(label)}</button>`).join('')}</div>
          <div id="customerOrderResults">${renderCustomerOrderResults()}</div></section>
        ` : ""}
      </section>`;
  }

  function safeCustomerPhone(value) {
    const phone = text(value).trim();
    return /^[+\d][\d\s().-]{2,40}$/.test(phone) ? `<a class="customer-phone" href="tel:${escapeHtml(phone.replace(/[\s().-]/g,''))}">${escapeHtml(phone)}</a>` : escapeHtml(phone || '-');
  }

  function renderCustomerOrderResults() {
    const history = state.customerOrders;
    if (history.loading || Number(history.customerId) !== Number(state.selectedCustomerDetailId)) return `<div class="empty" role="status">${escapeHtml(localLabel('正在读取订单…','Loading orders…'))}</div>`;
    if (history.error) return `<div class="error" role="alert">${escapeHtml(history.error)}<button class="small-action" type="button" data-refresh-customer-orders>${escapeHtml(localLabel('重试','Retry'))}</button></div>`;
    return `<p class="customer-history-count">${escapeHtml(localLabel('共 ' + history.total + ' 笔订单','' + history.total + ' orders'))}</p><div class="customer-order-list">${history.rows.length ? history.rows.map(order => {
      const active = order.financialActive === true, owing = active && Number(order.arrearsAmount || 0)>0;
      return `<article class="customer-order-row" data-mobile-row="order:${escapeHtml(order.orderNo)}"><div class="customer-order-row-head"><button type="button" data-detail="${escapeHtml(order.orderNo)}">${escapeHtml(order.orderNo)}${icon('chevron')}</button><span class="customer-order-status ${owing ? 'red' : ''}">${escapeHtml(active ? owing ? localLabel('有欠款','With debt') : localLabel('已结清','Settled') : localLabel('待收款','Pending'))}</span></div><p>${escapeHtml(order.date)} · ${Number(order.quantity || 0)} ${escapeHtml(localLabel('件','items'))}</p><div class="customer-order-row-footer"><div class="customer-order-row-amounts"><span>${escapeHtml(t('payableAmount'))}<strong>${escapeHtml(currencyMoneyFor(order.payableAmount || 0,order.currencyCode))}</strong></span><span>${escapeHtml(active ? t('arrearsAmount') : localLabel('未计入购买统计','Not in purchase totals'))}${active ? `<strong class="${owing ? 'red' : ''}">${escapeHtml(currencyMoneyFor(order.arrearsAmount || 0,order.currencyCode))}</strong>` : ''}</span></div>${canOrder() ? `<button class="small-action customer-repeat-order" type="button" data-buy-again="${escapeHtml(order.orderNo)}">${escapeHtml(t('buyAgain'))}</button>` : ''}</div></article>`;
    }).join('') : `<div class="empty">${escapeHtml(t('noOrders'))}</div>`}</div>${history.pageCount>1 ? `<div class="customer-history-paging"><button class="secondary-action" type="button" data-customer-orders-page="${history.page-1}" ${history.page<=1?'disabled':''}>${escapeHtml(localLabel('上一页','Previous'))}</button><span>${history.page} / ${history.pageCount}</span><button class="secondary-action" type="button" data-customer-orders-page="${history.page+1}" ${history.page>=history.pageCount?'disabled':''}>${escapeHtml(localLabel('下一页','Next'))}</button></div>` : ''}`;
  }

  function filteredOrders() {
    if (state.orderServerPaged) return state.orders || [];
    const needle = text(state.orderFilter).trim().toLowerCase();
    return (state.orders || []).filter((order) => {
      const date = text(order.date).slice(0, 10);
      if (state.orderStart && date < state.orderStart) return false;
      if (state.orderEnd && date > state.orderEnd) return false;
      if (!needle) return true;
      if (state.actor?.type === "customer") return text(order.orderNo).toLowerCase().includes(needle);
      return [order.orderNo, order.customer, order.salesRep, order.status].some((value) => text(value).toLowerCase().includes(needle));
    });
  }

  function renderOrders() {
    if (!canViewOrders()) return renderMe();
    if (state.orderDetail && !isLandscape()) return renderOrderDetail(state.orderDetail);
    const list = `
      <section class="orders-screen list-pane" data-pane-scroll="order-list" data-page-level="1">
        <div class="date-toolbar date-range">
          ${renderOrderDateTrigger("orderStart", state.orderStart)}
          <span>-</span>
          ${renderOrderDateTrigger("orderEnd", state.orderEnd)}
        </div>
        ${renderSearchBox("orderSearch", state.orderFilter || "", state.actor?.type === "customer" ? t("orderNoSearch") : t("orderSearch"), "refreshOrders")}
        <div id="orderResults">${renderOrderListHtml()}</div>
      </section>`;
    return isLandscape() ? `<section class="list-detail-workspace ${state.orderDetail ? "has-detail" : "no-detail"}">${list}<aside class="detail-pane" data-pane-scroll="order-detail">${state.orderDetail ? renderOrderDetail(state.orderDetail) : `<div class="detail-placeholder">${icon("orders")}<p>${escapeHtml(t("selectOrderHint"))}</p></div>`}</aside></section>` : list;
  }

  function renderOrderListHtml(orders = filteredOrders()) {
    const total = state.orderServerPaged ? Number(state.orderTotal || orders.length) : orders.length;
    const moreButton = state.orderServerPaged && state.orderHasMore
      ? `<button class="secondary-action mobile-load-more" id="loadMoreOrders" type="button" ${state.orderListLoading ? "disabled" : ""}>${escapeHtml(mobileWindowNextLabel('orders', t("loadMoreOrders"), true))}</button>`
      : "";
    return `
      ${mobileWindowPrevious('orders', 'loadPreviousOrders', state.orderListLoading, true)}
      <div class="order-list">
        ${orders.length ? orders.map((order, index) => renderOrderCard(order, index + ((mobilePageWindows.get('orders')?.first || 1) - 1) * state.orderPageSize, total)).join("") : `<div class="empty">${escapeHtml(t("noOrders"))}</div>`}
      </div>
      ${moreButton}`;
  }

  function renderOrderCard(order, index, total) {
    const financiallyActive = order.financialActive !== false;
    const paidAmount = Number(order.paidAmount || 0), arrearsAmount = Number(order.arrearsAmount || 0);
    const owing = financiallyActive && arrearsAmount > 0;
    const paymentState = !financiallyActive ? "pending" : arrearsAmount <= 0 ? "settled" : paidAmount > 0 ? "partial" : "unpaid";
    const customerNameField = state.actor?.type === "customer"
      ? ""
      : `<div class="order-customer-name"><dt>${escapeHtml(t("customer"))}</dt><dd>${escapeHtml(order.customer || "-")}</dd></div>`;
    const paymentStatusLabel = paymentState === "settled" ? localLabel("已结清", "Settled")
      : paymentState === "partial" ? localLabel("部分付款", "Partially paid")
      : paymentState === "unpaid" ? localLabel("全欠", "Unpaid")
      : localLabel("待收款", "Pending collection");
    const actions = [
      canOrder() ? `<button class="secondary-action" type="button" data-buy-again="${escapeHtml(order.orderNo)}">${escapeHtml(t("buyAgain"))}</button>` : "",
      order.canDelete || order.deletePermissionDeferred ? `<button class="danger-action" type="button" data-delete-order="${escapeHtml(order.orderNo)}">${escapeHtml(t("delete"))}</button>` : ""
    ].filter(Boolean);
    const itemPreviews = Array.isArray(order.itemPreviews) ? order.itemPreviews : [];
    const goodsPreview = itemPreviews.length
      ? `<div class="order-goods-preview"><dt>${escapeHtml(localLabel("商品预览", "Products"))}</dt><dd><span class="order-preview-items">${itemPreviews.map((item, index) => {
        const attributes = [item.size, item.color].filter(Boolean);
        return `<span class="order-preview-item"><span class="order-preview-name">${escapeHtml(orderItemDisplayName(item))}</span>${attributes.length ? `<small> · ${escapeHtml(attributes.join(" · "))}</small>` : ""}${index < itemPreviews.length - 1 ? `<span class="order-preview-separator" aria-hidden="true">；</span>` : ""}</span>`;
      }).join("")}</span>${order.itemPreviewMore ? `<span class="order-preview-more">${escapeHtml(localLabel("还有更多商品", "More products"))}</span>` : ""}</dd></div>`
      : order.itemNamesPreview ? `<div class="order-goods-preview"><dt>${escapeHtml(localLabel("商品预览", "Products"))}</dt><dd>${escapeHtml(order.itemNamesPreview)}</dd></div>` : "";
    const landscapeGoodsPreview = isLandscape() ? goodsPreview : "";
    const portraitGoodsPreview = isLandscape() ? "" : goodsPreview;
    return `
      <article class="order-card ${owing ? "owing" : "paid"} ${state.orderDetail?.orderNo === order.orderNo ? "is-selected" : ""}" data-payment-state="${paymentState}" data-mobile-row="order:${escapeHtml(order.orderNo)}">
        <div class="order-strip">
          <span class="order-payment-status">${escapeHtml(paymentStatusLabel)}</span>
          <strong>${escapeHtml(order.orderNo)}</strong>
          <button class="small-action" type="button" data-detail="${escapeHtml(order.orderNo)}">${escapeHtml(t("detail"))}</button>
        </div>
        <dl class="order-fields">
          <div class="order-time-cell"><dt>${escapeHtml(t("orderTime"))}</dt><dd>${escapeHtml(order.date)}</dd></div>
          ${customerNameField}
          <div class="order-item-count-cell"><dt>${escapeHtml(t("itemCount"))}</dt><dd>${money(order.quantity)}</dd></div>
          ${landscapeGoodsPreview}
          <div class="order-payable-cell"><dt>${escapeHtml(t("payableAmount"))}</dt><dd class="blue">${escapeHtml(currencyMoneyFor(order.payableAmount,order.currencyCode || order.commissionCurrencyCode))}</dd></div>
          <div class="order-paid-cell"><dt>${escapeHtml(t("paidAmount"))}</dt><dd class="green">${escapeHtml(currencyMoneyFor(order.paidAmount,order.currencyCode || order.commissionCurrencyCode))}</dd></div>
          <div class="order-arrears-cell"><dt>${escapeHtml(financiallyActive ? t("arrearsAmount") : localLabel('待收款','Pending'))}</dt><dd class="${owing ? 'red' : ''}">${escapeHtml(currencyMoneyFor(order.arrearsAmount,order.currencyCode || order.commissionCurrencyCode))}</dd></div>
          ${portraitGoodsPreview}
        </dl>
        ${actions.length ? `<div class="order-actions ${actions.length === 1 ? "single" : ""}">${actions.join("")}</div>` : ""}
      </article>`;
  }

  function bindOrderResultEvents(root = app) {
    root.querySelectorAll("[data-detail]").forEach((button) => {
      button.onclick = async () => {
        const requestId = nextMobileRequestId("orderDetail");
        const view = state.view;
        try {
          const result = await api(`/mobile/orders/${encodeURIComponent(button.dataset.detail)}`);
          if (!isLatestMobileRequest("orderDetail", requestId) || state.view !== view) return;
          disposeSharePreview();
          state.orderDetail = result.order;
          setError("");
          render();
          pushMobileHistory();
        } catch (error) {
          if (error.stale || !isLatestMobileRequest("orderDetail", requestId) || state.view !== view) return;
          setError(error);
          render();
        }
      };
    });
    root.querySelectorAll("[data-delete-order]").forEach((button) => {
      button.onclick = async () => {
        button.disabled = true; const label = button.textContent; button.textContent = localLabel('正在核对…', 'Checking…');
        try { await confirmDeleteOrder(button.dataset.deleteOrder); }
        finally { if (button.isConnected) { button.disabled = false; button.textContent = label; } }
      };
    });
    root.querySelectorAll("[data-buy-again]").forEach((button) => {
      button.onclick = () => confirmBuyAgain(button.dataset.buyAgain);
    });
  }

  function bindOrderListPagingEvents(root = app) {
    bindMobileWindowPrevious(root, 'loadPreviousOrders', () => state.orderListLoading, refreshOrderPage);
    const loadMore = root.querySelector("#loadMoreOrders");
    if (!loadMore) return;
    loadMore.onclick = async () => {
      if (state.orderListLoading || !state.orderHasMore) return;
      try {
        await mobilePagingFeedback(loadMore, () => refreshOrderPage({ append: true }));
      } catch (error) {
        setError(error);
        render();
      }
    };
  }

  function refreshOrderList() {
    refreshOrderPage().catch((error) => {
      setError(error);
      render();
    });
  }

  function paintOrderList() {
    const container = app.querySelector("#orderResults");
    if (!container) return;
    container.innerHTML = renderOrderListHtml();
    bindOrderResultEvents(container);
    bindOrderListPagingEvents(container);
  }

  function orderDetailLines(order = {}) {
    return (order.items || [])
      .map((item) => {
        const meta = goodsMetaById(item.goodsId);
        const snapshot = meta
          ? { ...goodsCartSnapshot(meta), name: orderItemDisplayName(item, meta) }
          : orderItemSnapshot(item);
        return { item, snapshot };
      })
      .sort((left, right) => compareMobileGoods(left.snapshot, right.snapshot));
  }

  function orderShareCompanyName() {
    return text(state.publicConfig?.companyName || state.publicConfig?.brandText).trim();
  }

  function orderShareFileName(order = {}) {
    const fallback = "order";
    const safeNo = text(order.orderNo || fallback)
      .trim()
      .replace(/[\\/:*?"<>|]+/g, "-")
      .replace(/\s+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80);
    return `${safeNo || fallback}.png`;
  }

  function customerPhoneForOrder(order = {}) {
    const customerId = Number(order.customerId);
    if (!Number.isSafeInteger(customerId) || customerId <= 0) return "";
    const customer = customerById(customerId);
    const actorPhone = state.actor?.type === "customer" && Number(state.actor.id) === customerId
      ? state.actor.phone : "";
    return text(customer?.phone || actorPhone).trim();
  }

  function whatsappUrlForOrder(order = {}, summary = "") {
    const phone = customerPhoneForOrder(order).replace(/\D/g, "");
    if (!phone) return "";
    return `https://wa.me/${phone}?text=${encodeURIComponent(summary)}`;
  }

  function orderShareItemLines(order = {}) {
    const rows = orderDetailLines(order);
    if (!rows.length) return [];
    return [
      `${t("orderItems")}:`,
      ...rows.flatMap(({ item, snapshot }, index) => {
        const name = snapshot.name || item.itemName || "-";
        const color = item.color || snapshot.color || "-";
        const size = item.size || snapshot.size || "-";
        return [
          `${index + 1}. ${name}`,
          `   ${t("color")}: ${color} / ${t("size")}: ${size}`,
          `   ${money(item.quantity)} x ${currencyMoneyFor(item.unitPrice,order.currencyCode)} = ${currencyMoneyFor(item.pricingVersion===2?item.linePriceAmount:item.amount,order.currencyCode)}`,
          ...(item.pricingVersion===2?[`   ${t('pricingDiscount')}: ${currencyMoneyFor(item.orderDiscountAllocated,order.currencyCode)}; ${t('pricingNet')}: ${currencyMoneyFor(item.amount,order.currencyCode)}`]:[])
        ];
      })
    ];
  }

  function orderShareText(order = {}) {
    const lines = [
      orderShareCompanyName(),
      `${t("orderNo")}: ${text(order.orderNo) || "-"}`,
      `${t("orderTime")}: ${text(order.date) || "-"}`,
      `${t("customer")}: ${text(order.customer) || "-"}`,
      `${t("salesRep")}: ${text(order.salesRep) || "-"}`,
      `${t("orderStatus")}: ${statusLabel(order.status)}`,
      ...orderShareItemLines(order),
      `${t("payableAmount")}: ${currencyMoneyFor(order.payableAmount,order.currencyCode || order.commissionCurrencyCode)}`,
      `${t("paidAmount")}: ${currencyMoneyFor(order.paidAmount,order.currencyCode || order.commissionCurrencyCode)}`,
      `${t("arrearsAmount")}: ${currencyMoneyFor(order.arrearsAmount,order.currencyCode || order.commissionCurrencyCode)}`
    ];
    return lines.filter(Boolean).join("\n");
  }

  function canvasFont(size, weight = 400) {
    return `${weight} ${size}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif`;
  }

  function roundedRect(ctx, x, y, width, height, radius = 8) {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + r);
    ctx.lineTo(x + width, y + height - r);
    ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    ctx.lineTo(x + r, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function fillRoundedRect(ctx, x, y, width, height, radius, color) {
    roundedRect(ctx, x, y, width, height, radius);
    ctx.fillStyle = color;
    ctx.fill();
  }

  function strokeRoundedRect(ctx, x, y, width, height, radius, color) {
    roundedRect(ctx, x, y, width, height, radius);
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  function wrapCanvasText(ctx, value, maxWidth) {
    const source = text(value).trim() || "-";
    const lines = [];
    source.split(/\r?\n/).forEach((paragraph) => {
      const raw = paragraph.trim();
      if (!raw) {
        lines.push("");
        return;
      }
      const tokens = /\s/.test(raw) ? raw.split(/(\s+)/).filter(Boolean) : Array.from(raw);
      let line = "";
      tokens.forEach((token) => {
        const candidate = line ? `${line}${token}` : token.trimStart();
        if (ctx.measureText(candidate).width <= maxWidth) {
          line = candidate;
          return;
        }
        if (line) lines.push(line.trimEnd());
        let fragment = token.trimStart();
        if (ctx.measureText(fragment).width <= maxWidth) {
          line = fragment;
          return;
        }
        line = "";
        Array.from(fragment).forEach((char) => {
          const next = `${line}${char}`;
          if (ctx.measureText(next).width <= maxWidth) {
            line = next;
          } else {
            if (line) lines.push(line);
            line = char;
          }
        });
      });
      if (line) lines.push(line.trimEnd());
    });
    return lines.length ? lines : ["-"];
  }

  function drawTextLines(ctx, lines, x, y, lineHeight) {
    lines.forEach((line, index) => {
      ctx.fillText(line, x, y + index * lineHeight);
    });
  }

  function drawFittedRightText(ctx, value, x, y, maxWidth, maxSize, minSize, weight, color) {
    const content = text(value) || "-";
    let size = maxSize;
    ctx.textAlign = "right";
    ctx.fillStyle = color;
    while (size > minSize) {
      ctx.font = canvasFont(size, weight);
      if (ctx.measureText(content).width <= maxWidth) break;
      size -= 2;
    }
    ctx.font = canvasFont(size, weight);
    ctx.fillText(content, x + maxWidth, y);
    ctx.textAlign = "left";
  }

  function canvasToPngBlob(canvas) {
    const dataUrl = canvas.toDataURL("image/png");
    const commaIndex = dataUrl.indexOf(",");
    if (commaIndex < 0) throw new Error(t("shareImageFailed"));
    const binary = atob(dataUrl.slice(commaIndex + 1));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes], { type: "image/png" });
  }

  function generateOrderImageBlob(order = {}) {
    const width = 1080;
    const padding = 64;
    const contentWidth = width - padding * 2;
    const measureCanvas = document.createElement("canvas");
    const measureCtx = measureCanvas.getContext("2d");
    if (!measureCtx) throw new Error(t("shareImageFailed"));
    measureCtx.textBaseline = "top";

    const company = orderShareCompanyName();
    measureCtx.font = canvasFont(44, 800);
    const companyLines = company ? wrapCanvasText(measureCtx, company, contentWidth) : [];
    measureCtx.font = canvasFont(34, 800);
    const orderNoLines = wrapCanvasText(measureCtx, `${t("orderNo")}: ${text(order.orderNo) || "-"}`, contentWidth);

    const fieldPairs = [
      [t("orderTime"), order.date || "-"],
      [t("customer"), order.customer || "-"],
      [t("salesRep"), order.salesRep || "-"],
      [t("orderStatus"), statusLabel(order.status)]
    ];
    const fieldRows = fieldPairs.map(([label, value]) => {
      measureCtx.font = canvasFont(26, 700);
      const labelLines = wrapCanvasText(measureCtx, label, 210);
      measureCtx.font = canvasFont(30, 600);
      const valueLines = wrapCanvasText(measureCtx, value, contentWidth - 270);
      return {
        labelLines,
        valueLines,
        height: Math.max(labelLines.length * 34, valueLines.length * 38, 38)
      };
    });

    const amountWidth = 238;
    const itemLeftWidth = contentWidth - amountWidth - 26;
    const itemRows = orderDetailLines(order).map(({ item, snapshot }, index) => {
      measureCtx.font = canvasFont(30, 800);
      const name = `${index + 1}. ${snapshot.name || item.itemName || "-"}`;
      const nameLines = wrapCanvasText(measureCtx, name, itemLeftWidth);
      measureCtx.font = canvasFont(26, 500);
      const metaLines = wrapCanvasText(
        measureCtx,
        `${t("color")}: ${item.color || "-"}   ${t("size")}: ${item.size || "-"}`,
        itemLeftWidth
      );
      const priceLines = wrapCanvasText(measureCtx, `${money(item.quantity)} x ${currencyMoneyFor(item.unitPrice,order.currencyCode)}`, itemLeftWidth);
      if(item.pricingVersion===2) priceLines.push(...wrapCanvasText(measureCtx,`${t('pricingSubtotal')}: ${currencyMoneyFor(item.linePriceAmount,order.currencyCode)} − ${t('pricingDiscount')}: ${currencyMoneyFor(item.orderDiscountAllocated,order.currencyCode)}`,itemLeftWidth));
      const leftHeight = nameLines.length * 36 + metaLines.length * 30 + priceLines.length * 30 + 14;
      return {
        item,
        nameLines,
        metaLines,
        priceLines,
        height: Math.max(leftHeight, 58)
      };
    });

    const companyHeight = companyLines.length ? companyLines.length * 54 + 8 : 0;
    const orderNoHeight = orderNoLines.length * 42;
    const fieldsHeight = fieldRows.reduce((sum, row) => sum + row.height + 12, 0) + 28;
    const itemsHeight = itemRows.reduce((sum, row) => sum + row.height + 20, 0);
    const totalsHeight = 212;
    const height = padding + companyHeight + orderNoHeight + 28 + fieldsHeight + 34 + 40 + itemsHeight + 34 + totalsHeight + padding;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(t("shareImageFailed"));
    ctx.textBaseline = "top";
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);

    let y = padding;
    if (companyLines.length) {
      ctx.font = canvasFont(44, 800);
      ctx.fillStyle = "#242833";
      drawTextLines(ctx, companyLines, padding, y, 54);
      y += companyLines.length * 54 + 8;
    }

    ctx.font = canvasFont(34, 800);
    ctx.fillStyle = "#4167ff";
    drawTextLines(ctx, orderNoLines, padding, y, 42);
    y += orderNoLines.length * 42 + 28;

    fillRoundedRect(ctx, padding, y, contentWidth, fieldsHeight, 16, "#f7f8fc");
    strokeRoundedRect(ctx, padding, y, contentWidth, fieldsHeight, 16, "#e4e7ee");
    let rowY = y + 20;
    fieldRows.forEach((row) => {
      ctx.font = canvasFont(26, 700);
      ctx.fillStyle = "#707783";
      drawTextLines(ctx, row.labelLines, padding + 24, rowY + 2, 34);
      ctx.font = canvasFont(30, 600);
      ctx.fillStyle = "#242833";
      drawTextLines(ctx, row.valueLines, padding + 250, rowY, 38);
      rowY += row.height + 12;
    });
    y += fieldsHeight + 34;

    ctx.font = canvasFont(32, 800);
    ctx.fillStyle = "#242833";
    ctx.fillText(t("orderItems"), padding, y);
    y += 48;

    itemRows.forEach((row) => {
      const rowStart = y;
      ctx.font = canvasFont(30, 800);
      ctx.fillStyle = "#242833";
      drawTextLines(ctx, row.nameLines, padding, y, 36);
      y += row.nameLines.length * 36 + 4;
      ctx.font = canvasFont(26, 500);
      ctx.fillStyle = "#707783";
      drawTextLines(ctx, row.metaLines, padding, y, 30);
      y += row.metaLines.length * 30;
      drawTextLines(ctx, row.priceLines, padding, y, 30);
      drawFittedRightText(
        ctx,
        currencyMoneyFor(row.item.amount,order.currencyCode),
        padding + itemLeftWidth + 26,
        rowStart + 2,
        amountWidth,
        30,
        22,
        800,
        "#e5654f"
      );
      y = rowStart + row.height;
      ctx.strokeStyle = "#edf0f5";
      ctx.beginPath();
      ctx.moveTo(padding, y + 10);
      ctx.lineTo(padding + contentWidth, y + 10);
      ctx.stroke();
      y += 20;
    });

    fillRoundedRect(ctx, padding, y, contentWidth, totalsHeight, 16, "#f8fbff");
    strokeRoundedRect(ctx, padding, y, contentWidth, totalsHeight, 16, "#dce6ff");
    const totalRows = [
      [t("orderAmount"), currencyMoneyFor(order.orderAmount,order.currencyCode || order.commissionCurrencyCode)],
      [t("payableAmount"), currencyMoneyFor(order.payableAmount,order.currencyCode || order.commissionCurrencyCode), "#4167ff"],
      [t("paidAmount"), currencyMoneyFor(order.paidAmount,order.currencyCode || order.commissionCurrencyCode), "#2f9b4f"],
      [t("arrearsAmount"), currencyMoneyFor(order.arrearsAmount,order.currencyCode || order.commissionCurrencyCode), "#d72d35"]
    ];
    rowY = y + 24;
    totalRows.forEach(([label, value, color]) => {
      ctx.font = canvasFont(28, 700);
      ctx.fillStyle = "#535b66";
      ctx.fillText(label, padding + 24, rowY);
      drawFittedRightText(ctx, value, padding + contentWidth - 384, rowY - 2, 360, 32, 22, 800, color || "#242833");
      rowY += 42;
    });

    return canvasToPngBlob(canvas);
  }

  function createShareFile(blob, fileName) {
    if (typeof File !== "function") return null;
    try {
      return new File([blob], fileName, { type: blob.type || "image/png" });
    } catch (_error) {
      return null;
    }
  }

  function canNativeShare(data) {
    if (typeof navigator === "undefined" || typeof navigator.share !== "function") return false;
    if (typeof navigator.canShare !== "function") return true;
    try {
      return navigator.canShare(data);
    } catch (_error) {
      return false;
    }
  }

  function nativeShareSupport(file, summary) {
    if (typeof window !== "undefined" && window.isSecureContext === false) {
      return { canShareFiles: false, canShareText: false, reason: "insecure" };
    }
    if (typeof navigator === "undefined" || typeof navigator.share !== "function") {
      return { canShareFiles: false, canShareText: false, reason: "notSupported" };
    }
    const textData = { text: summary || t("shareImageFallbackTitle") };
    const canShareFiles = Boolean(file && canNativeShare({ files: [file] }));
    const canShareText = canNativeShare(textData);
    return {
      canShareFiles,
      canShareText,
      reason: canShareFiles ? "" : "fileUnsupported"
    };
  }

  function shareFallbackMessage(reason, textShared) {
    if (textShared) return t("shareTextOnly");
    if (reason === "insecure") return t("shareInsecureContext");
    if (reason === "notSupported") return t("shareNotSupported");
    if (reason === "fileUnsupported") return t("shareFileUnsupported");
    if (reason === "launchFailed") return t("shareLaunchFailed");
    return t("shareUnavailable");
  }

  function isShareCancel(error) {
    return error?.name === "AbortError";
  }

  function disposeSharePreview() {
    const imageUrl = state.sharePreview?.imageUrl || "";
    if (imageUrl.startsWith("blob:")) URL.revokeObjectURL(imageUrl);
    state.sharePreview = null;
  }

  function openShareFallback(order, blob, fileName, summary) {
    disposeSharePreview();
    const imageUrl = URL.createObjectURL(blob);
    state.sharePreview = {
      imageUrl,
      fileName,
      summary,
      whatsappUrl: whatsappUrlForOrder(order, summary)
    };
    pushMobileHistory();
  }

  function closeSharePreview() {
    if (goBackIfCurrentLayer("sharePreview")) return;
    finishAfterMotion(".order-share-backdrop", () => {
      disposeSharePreview();
      render();
      replaceCurrentMobileHistory();
    });
  }

  async function copyTextToClipboard(value, isCurrent = () => true) {
    const content = text(value).trim();
    if (!content) return false;
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(content);
        return true;
      } catch (_error) {
        // Fall through to the legacy path used by LAN HTTP pages.
      }
    }
    if (!isCurrent()) return false;
    const textarea = document.createElement("textarea");
    textarea.value = content;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    textarea.style.top = "0";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    try {
      textarea.focus({ preventScroll: true });
    } catch (_error) {
      textarea.focus();
    }
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch (_error) {
      copied = false;
    }
    textarea.remove();
    return copied;
  }

  async function copyShareText() {
    const preview = state.sharePreview, epoch = sessionEpoch, requestId = nextMobileRequestId('shareCopy');
    const isCurrent = () => epoch === sessionEpoch && isLatestMobileRequest('shareCopy', requestId) && state.sharePreview === preview;
    const copied = await copyTextToClipboard(preview?.summary || "", isCurrent);
    if (!isCurrent()) return;
    setMessage(copied ? t("shareTextCopied") : t("shareTextCopyFailed"), { timeoutMs: copied ? 2400 : 4200 });
    syncStatusBanner();
  }

  async function shareOrderImage(order = state.orderDetail) {
    if (!order || state.orderShareLoading) return;
    const epoch = sessionEpoch, requestId = nextMobileRequestId('orderShare'), view = state.view;
    const ownsRequest = () => epoch === sessionEpoch && isLatestMobileRequest('orderShare', requestId);
    const isCurrent = () => ownsRequest() && state.view === view && state.orderDetail === order;
    state.orderShareLoading = true;
    setError("");
    render();
    try {
      const blob = generateOrderImageBlob(order);
      const fileName = orderShareFileName(order);
      const summary = orderShareText(order);
      const file = createShareFile(blob, fileName);
      const support = nativeShareSupport(file, summary);
      let fallbackReason = support.reason;
      let textShared = false;
      let fileShareFailed = false;
      if (support.canShareFiles) {
        try {
          await navigator.share({
            title: text(order.orderNo) || t("shareImageFallbackTitle"),
            text: summary,
            files: [file]
          });
          return;
        } catch (error) {
          if (!isCurrent()) return;
          if (isShareCancel(error)) return;
          fileShareFailed = true;
          fallbackReason = "launchFailed";
        }
      }
      if ((fileShareFailed || !support.canShareFiles) && support.canShareText) {
        try {
          await navigator.share({
            title: text(order.orderNo) || t("shareImageFallbackTitle"),
            text: summary
          });
          textShared = true;
        } catch (error) {
          if (!isCurrent()) return;
          if (isShareCancel(error)) return;
          fallbackReason = "launchFailed";
        }
      }
      if (!isCurrent()) return;
      openShareFallback(order, blob, fileName, summary);
      setMessage(shareFallbackMessage(fallbackReason, textShared), { timeoutMs: 4200 });
    } catch (error) {
      if (isCurrent()) setError(error || t("shareImageFailed"));
    } finally {
      if (ownsRequest()) {
        state.orderShareLoading = false;
        render();
      }
    }
  }

  function renderOrderShareSheet() {
    const preview = state.sharePreview;
    if (!preview) return "";
    return `
      <div class="sheet-backdrop order-share-backdrop">
        <section class="bottom-sheet order-share-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(t("shareImageFallbackTitle"))}">
          <div class="sheet-actions">
            <button class="sheet-link" id="closeSharePreview" type="button">${escapeHtml(t("closeSharePreview"))}</button>
            <strong>${escapeHtml(t("shareImageFallbackTitle"))}</strong>
            <span class="sheet-link primary sheet-spacer" aria-hidden="true"></span>
          </div>
          <div class="share-preview-body">
            <img class="share-preview-image" src="${escapeHtml(preview.imageUrl)}" alt="${escapeHtml(t("shareImageFallbackTitle"))}">
            <p class="share-preview-hint">${escapeHtml(t("shareImageHint"))}</p>
            <textarea class="share-preview-text" readonly aria-label="${escapeHtml(t("copyShareText"))}">${escapeHtml(preview.summary)}</textarea>
          </div>
          <div class="share-preview-actions">
            <a class="secondary-action share-preview-link" href="${escapeHtml(preview.imageUrl)}" download="${escapeHtml(preview.fileName)}">
              ${icon("download")}
              <span>${escapeHtml(t("saveImage"))}</span>
            </a>
            <button class="secondary-action share-preview-link" id="copyShareText" type="button">
              ${icon("copy")}
              <span>${escapeHtml(t("copyShareText"))}</span>
            </button>
            ${preview.whatsappUrl ? `
              <a class="secondary-action share-preview-link" href="${escapeHtml(preview.whatsappUrl)}" target="_blank" rel="noopener">
                <span>${escapeHtml(t("whatsappText"))}</span>
              </a>
            ` : ""}
          </div>
        </section>
      </div>`;
  }

  function bindOrderShareSheetEvents() {
    const backdrop = app.querySelector(".order-share-backdrop");
    if (!backdrop) return;
    backdrop.onclick = (event) => {
      if (event.target === backdrop) closeSharePreview();
    };
    const close = app.querySelector("#closeSharePreview");
    if (close) close.onclick = closeSharePreview;
    const copy = app.querySelector("#copyShareText");
    if (copy) copy.onclick = () => copyShareText();
  }

  function renderOrderDetail(order) {
    const lines = orderDetailLines(order);
    const customerParent = state.view === 'customers' && Boolean(state.selectedCustomerDetailId);
    const level = customerParent ? 3 : 2;
    return `
      <section class="order-detail" data-page-level="${level}">
        ${renderMobileDetailToolbar('backOrders',localLabel('订单详情','Order details'),customerParent ? localLabel('客户详情','Customer details') : t(state.view === 'customers' ? 'navCustomers' : 'navOrders'),level)}
        <article class="detail-card order-profile">
          <div class="order-profile-heading"><h2>${escapeHtml(order.orderNo)}</h2><button class="primary-action order-share-button ${state.orderShareLoading ? 'is-loading' : ''}" id="shareOrderImage" type="button" aria-label="${escapeHtml(state.orderShareLoading ? t('sharingOrderImage') : t('shareOrderImage'))}" title="${escapeHtml(t('shareOrderImage'))}" ${state.orderShareLoading ? 'disabled' : ''}>${icon('share')}</button></div>
          <dl class="order-fields order-identity-fields">
            <div><dt>${escapeHtml(t("orderTime"))}</dt><dd>${escapeHtml(order.date)}</dd></div>
            <div><dt>${escapeHtml(t("customer"))}</dt><dd>${escapeHtml(order.customer)}</dd></div>
            <div><dt>${escapeHtml(t("salesRep"))}</dt><dd>${escapeHtml(order.salesRep || "-")}</dd></div>
            <div><dt>${escapeHtml(t("orderStatus"))}</dt><dd>${escapeHtml(statusLabel(order.status))}</dd></div>
          </dl>
          <dl class="order-fields order-finance-fields">
            <div><dt>${escapeHtml(t("payableAmount"))}</dt><dd class="blue">${escapeHtml(currencyMoneyFor(order.payableAmount,order.currencyCode || order.commissionCurrencyCode))}</dd></div>
            <div><dt>${escapeHtml(t("paidAmount"))}</dt><dd class="green">${escapeHtml(currencyMoneyFor(order.paidAmount,order.currencyCode || order.commissionCurrencyCode))}</dd></div>
            <div><dt>${escapeHtml(order.financialActive === false ? localLabel('待收款','Pending') : t("arrearsAmount"))}</dt><dd class="${order.financialActive !== false && Number(order.arrearsAmount || 0)>0 ? 'red' : ''}">${escapeHtml(currencyMoneyFor(order.arrearsAmount,order.currencyCode || order.commissionCurrencyCode))}</dd></div>
          </dl>
        </article>
        <div class="detail-items-heading"><h3>${escapeHtml(localLabel('商品明细','Items'))}</h3><span>${money(order.quantity || 0)} ${escapeHtml(localLabel('件','items'))}</span></div>
        <div class="detail-items">
          ${lines.map(({ item, snapshot }) => `
            <article class="detail-item">
              <strong>${escapeHtml(snapshot.name || item.itemName)}</strong>
              <span>${escapeHtml(item.color || "-")} / ${escapeHtml(item.size || "-")}</span>
              <span>${money(item.quantity)} × ${escapeHtml(currencyMoneyFor(item.unitPrice,order.currencyCode))}</span>
              ${item.pricingVersion===2?`<div class="detail-price-breakdown"><span>${escapeHtml(t('pricingSubtotal'))}: ${escapeHtml(currencyMoneyFor(item.linePriceAmount,order.currencyCode))}</span><span>${escapeHtml(t('pricingDiscount'))}: −${escapeHtml(currencyMoneyFor(item.orderDiscountAllocated,order.currencyCode))}</span></div>`:''}
              <b>${escapeHtml(currencyMoneyFor(item.amount,order.currencyCode))}</b>
            </article>
          `).join("")}
        </div>
      </section>`;
  }

  function renderCommissionToolbar() {
    return `<div class="date-toolbar month-box commission-heading-toolbar">
      ${renderMonthTrigger("commissionMonth", state.commissionMonth || currentMonth())}
      <button class="icon-button" id="refreshCommission" type="button" aria-label="${escapeHtml(t("refresh"))}">${icon("refresh")}</button>
    </div>`;
  }

  function renderCommissionListEntry(row, index) {
    const commission = row.earnedAmount ?? row.commission ?? row.commissionEarned;
    return `<button type="button" class="commission-list-entry ${state.commissionSelection === commissionRowKey(row) ? "is-selected" : ""}" data-commission-row="${index}"><strong>${escapeHtml(row.orderNo || row.returnNo || t("commissionEntries"))}</strong><span>${escapeHtml(row.eventType ? commissionEventLabel(row.eventType) : commissionLabel(row.label))}</span><small>${escapeHtml(row.time || "")}</small><b><small>${escapeHtml(t(commission !== undefined && commission !== null ? "earnedCommission" : "paymentAmount"))}</small>${escapeHtml(currencyMoneyFor(commission ?? row.amount ?? 0, row.currencyCode || currencyCode()))}</b></button>`;
  }

  function renderCommission(options = {}) {
    if (!canViewCommission()) return renderMe();
    const month = state.commissionMonth || currentMonth();
    const databaseCommission = state.commissionData?.month === month ? state.commissionData : null;
    let rows = [];
    let currencies = [];
    let progress = [];
    let hasMore = false;
    let effectiveCommissionCount = 0;
    let noCommissionCount = 0;
    if (databaseCommission) {
      const summary = databaseCommission.summary || {};
      currencies = Array.isArray(summary.currencies) && summary.currencies.length
        ? summary.currencies
        : [{
          currencyCode: currencyCode(),
          salesAmount: Number(summary.salesAmount ?? summary.payable ?? 0),
          commissionBase: Number(summary.commissionBase ?? summary.base ?? 0),
          earnedAmount: Number(summary.earnedAmount ?? summary.commission ?? 0),
          instantDeduction: Number(summary.instantDeduction ?? summary.commissionDeduction ?? 0),
          walletAmount: Number(summary.walletAmount || 0),
          deferredAmount: Number(summary.deferredAmount || 0),
          offlineAmount: Number(summary.offlineAmount || 0),
          availableBalance: Number(summary.availableBalance || 0),
          recoveryBalance: Number(summary.recoveryBalance || 0)
        }];
      progress = Array.isArray(summary.progress) ? summary.progress : [];
      rows = databaseCommission.rows || [];
      hasMore = Boolean(state.commissionHasMore);
      effectiveCommissionCount = Number(summary.effectiveCommissionCount
        ?? currencies.reduce((sum, item) => sum + Number(item.effectiveCommissionCount || 0), 0));
      noCommissionCount = Number(summary.noCommissionCount
        ?? currencies.reduce((sum, item) => sum + Number(item.noCommissionCount || 0), 0));
    }
    const moreButton = hasMore
      ? `<button class="secondary-action mobile-load-more" id="loadMoreCommission" type="button" ${state.commissionLoading ? "disabled" : ""}>${escapeHtml(mobileWindowNextLabel('commission', t("loadMoreCommission"), true))}</button>`
      : "";
    const selectedIndex = rows.findIndex(row => commissionRowKey(row) === state.commissionSelection);
    return `
      <section class="commission-screen">
        ${isLandscape() ? "" : renderCommissionToolbar()}
        <div class="commission-workspace ${selectedIndex >= 0 ? "has-selection" : ""}">
        <div class="commission-overview" data-pane-scroll="commission-summary">
        <div class="commission-summary-stack motion-summary-group${options.pendingSummary ? " motion-summary-pending" : ""}">
          ${currencies.length ? currencies.map((summary) => renderCommissionCurrencySummary(summary)).join("") : `<div class="empty">${escapeHtml(t("noCommission"))}</div>`}
        </div>
        ${progress.length ? `<section class="commission-progress-list">
          <h3>${escapeHtml(t("monthlyProgress"))}</h3>
          ${progress.map((item) => renderCommissionProgress(item)).join("")}
        </section>` : ""}
        </div>
        <div class="commission-records" data-pane-scroll="commission-list">
        <header class="commission-records-heading"><h2>${escapeHtml(t("commissionEntries"))}</h2><div class="commission-record-counts"><span class="commission-earned-count">${escapeHtml(t("commissionEarnedCount", { count: money(effectiveCommissionCount) }))}</span><span class="commission-zero-count">${escapeHtml(t("commissionZeroCount", { count: money(noCommissionCount) }))}</span></div></header>
        ${mobileWindowPrevious('commission', 'loadPreviousCommission', state.commissionLoading, true)}
        <div class="commission-list">
          ${rows.length ? rows.map((row, index) => isLandscape() ? renderCommissionListEntry(row,index) : renderCommissionRow(row, index)).join("") : `<div class="empty">${escapeHtml(t("noCommission"))}</div>`}
        </div>
        ${moreButton}
        </div>
        ${isLandscape() && selectedIndex >= 0 ? `<aside class="commission-inspector" data-pane-scroll="commission-detail"><button type="button" class="back-button" data-commission-close>${escapeHtml(t("back"))}</button>${renderCommissionRow(rows[selectedIndex], selectedIndex)}</aside>` : ""}
        </div>
      </section>`;
  }

  function commissionRowKey(row) {
    return JSON.stringify([row.id || "", row.orderNo || "", row.returnNo || "", row.time || "", row.eventType || row.label || ""]);
  }

  function renderCommissionCurrencySummary(summary = {}) {
    const code = text(summary.currencyCode || currencyCode());
    const cells = [
      [t("salesAmount"), summary.salesAmount],
      [t("commissionBase"), summary.commissionBase],
      [t("earnedCommission"), summary.earnedAmount],
      [t("instantDeduction"), summary.instantDeduction],
      [t("walletCredit"), summary.walletAmount],
      [t("deferredPayable"), summary.deferredAmount],
      [t("offlinePaid"), summary.offlineAmount],
      [t("availableBalance"), summary.availableBalance],
      [t("recoveryBalance"), summary.recoveryBalance]
    ];
    return `<article class="commission-summary" data-currency="${escapeHtml(code)}">
      <header><strong>${escapeHtml(code)}</strong><span>${escapeHtml(t("currency"))}</span></header>
      ${cells.map(([label, value]) => `<div><span>${escapeHtml(label)}</span><strong>${escapeHtml(currencyMoneyFor(value, code))}</strong></div>`).join("")}
    </article>`;
  }

  function renderCommissionProgress(item = {}) {
    const code = text(item.currencyCode || currencyCode());
    const next = item.nextThreshold === null || item.nextThreshold === undefined
      ? t("allTiersReached")
      : `${t("nextTierGap")}: ${currencyMoneyFor(item.amountToNext, code)}`;
    return `<article class="commission-progress-card">
      ${state.actor?.type === "customer" ? "" : `<strong>${escapeHtml(item.customerName || "-")}</strong>`}
      <span>${escapeHtml(code)} · ${escapeHtml(currencyMoneyFor(item.currentBase, code))}</span>
      <small>${escapeHtml(next)}</small>
    </article>`;
  }

  function paymentRowsForOrder(order) {
    const records = Array.isArray(order.paymentRecords) ? order.paymentRecords : [];
    return records.filter(paymentRecordHasRecordedAction).map((record) => paymentRowForRecord(order, record));
  }

  function paymentRowForRecord(order, record) {
    return {
      time: record.time || order.date,
      orderNo: order.orderNo,
      amount: paymentRecordTotalAmount(record),
      method: record.method || record.source || "unsettled",
      label: "Effective commission"
    };
  }

  function renderCommissionRow(row, index) {
    const code = text(row.currencyCode || currencyCode());
    const legacyAmount = row.amount !== undefined ? Number(row.amount || 0) : null;
    const values = [
      [t("commissionBase"), row.baseAmount],
      [t("earnedCommission"), row.earnedAmount],
      [t("instantDeduction"), row.deductionAmount],
      [t("walletCredit"), row.walletAmount],
      [t("deferredPayable"), row.deferredAmount],
      [t("offlinePaid"), row.offlineAmount],
      [t("balanceChange"), row.balanceDelta],
      [t("recoveryChange"), row.recoveryDelta]
    ].filter(([, value]) => Number(value || 0) !== 0);
    return `
      <article class="commission-card">
          <b>${index + 1}</b>
        <dl class="order-fields">
          <div><dt>${escapeHtml(t("time"))}</dt><dd>${escapeHtml(row.time)}</dd></div>
          ${state.actor?.type === "customer" || !row.customerName ? "" : `<div><dt>${escapeHtml(t("customer"))}</dt><dd>${escapeHtml(row.customerName)}</dd></div>`}
          ${row.orderNo ? `<div><dt>${escapeHtml(t("orderNo"))}</dt><dd>${escapeHtml(row.orderNo)}</dd></div>` : ""}
          ${row.returnNo ? `<div><dt>${escapeHtml(t("returnNo"))}</dt><dd>${escapeHtml(row.returnNo)}</dd></div>` : ""}
          <div><dt>${escapeHtml(t("eventType"))}</dt><dd><span class="tag">${escapeHtml(row.eventType ? commissionEventLabel(row.eventType) : commissionLabel(row.label))}</span></dd></div>
          ${row.rule?.type ? `<div><dt>${escapeHtml(t("rate"))}</dt><dd>${escapeHtml(commissionRuleTypeLabel(row.rule.type))}</dd></div>` : ""}
          ${legacyAmount !== null ? `<div><dt>${escapeHtml(t("paymentAmount"))}</dt><dd>${escapeHtml(currencyMoneyFor(legacyAmount, code))}</dd></div>` : ""}
          ${values.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(currencyMoneyFor(value, code))}</dd></div>`).join("")}
          ${row.adjustmentReason ? `<div><dt>${escapeHtml(t("label"))}</dt><dd>${escapeHtml(row.adjustmentReason)}</dd></div>` : ""}
        </dl>
      </article>`;
  }

  function renderMe() {
    const customer = currentCustomer();
    const displayName = state.actor?.displayName || state.actor?.name || "";
    const initial = text(displayName).trim().charAt(0).toUpperCase() || "M";
    let rows = [];
    if (state.actor?.type === "salesRep") {
      const customerTotal = Number(state.customerSummary?.total || state.customerTotal || state.customers.length);
      const customerArrears = Number(state.customerSummary?.arrearsAmount || (state.customers || []).reduce((sum, item) => sum + Number(item.arrearsAmount || 0), 0));
      rows = [
        [t("role"), roleLabel("salesRep")],
        [t("username"), displayName],
        [t("customers"), t("customersCount", { count: customerTotal })],
        [t("customerArrears"), currencyMoney(customerArrears)],
        [t("version"), state.publicConfig?.appVersion || "-"]
      ];
    } else if (state.actor?.type === "user") {
      const customerTotal = Number(state.customerSummary?.total || state.customerTotal || state.customers.length);
      rows = [
        [t("role"), roleLabel("user")],
        [t("username"), state.actor?.username || state.actor?.name || displayName],
        [t("customers"), t("customersCount", { count: customerTotal })],
        [t("permissions"), state.actor?.isAdmin ? "admin" : (state.actor?.permissions || []).join(", ") || "-"],
        [t("version"), state.publicConfig?.appVersion || "-"]
      ];
    } else {
      rows = [
        [t("role"), roleLabel("customer")],
        [t("username"), displayName],
        [t("phone"), customer?.phone || state.actor?.phone || "-"],
        [t("salesRep"), customer?.salesRep || state.actor?.salesRep || "-"],
        [t("currentTotalArrears"), currencyMoney(customer?.arrearsAmount || 0)],
        [t("unreturnedSampleQuantity"), sampleQuantityText(customer?.unreturnedSampleQuantity || 0)],
        [t("customerOrders"), money(customer?.orderCount || 0)],
        [t("lastOrderDate"), customer?.lastOrderDate || "-"],
        [t("commissionBalance"), currencyMoney(customer?.commissionBalance ?? state.actor?.commissionBalance ?? 0)],
        [t("version"), state.publicConfig?.appVersion || "-"]
      ];
    }
    return `
      <section class="me-screen">
        <div class="me-profile">
        <div class="me-hero">
          <div class="me-company-context">${escapeHtml(companyLabel())}<small>${escapeHtml(state.binding?.connectionCode || "")}</small></div>
          <div class="avatar">${escapeHtml(initial)}</div>
          <div>
            <h2>${escapeHtml(displayName)}</h2>
            <p>${escapeHtml(roleLabel())}</p>
          </div>
        </div>
        <article class="me-card">
          <div class="me-row language-row">
            <span>${escapeHtml(t("language"))}</span>
            ${languageSwitchHtml()}
          </div>
          ${rows.map(([label, value]) => `
            <div class="me-row">
              <span>${escapeHtml(label)}</span>
              <strong>${escapeHtml(value)}</strong>
            </div>
          `).join("")}
        </article>
        </div>
        <aside class="me-tools"><h2>${escapeHtml(t("accountTools"))}</h2>
        ${canViewCustomers() ? `<button class="workspace-shortcut" type="button" data-workspace-view="customers">${icon("customers")}<span>${escapeHtml(t("navCustomers"))}</span>${icon("chevron")}</button>` : ""}
        ${canViewOrders() ? `<button class="workspace-shortcut" type="button" data-workspace-view="orders">${icon("orders")}<span>${escapeHtml(t("navOrders"))}</span>${icon("chevron")}</button>` : ""}
        ${canViewCommission() ? `<button class="workspace-shortcut" type="button" data-workspace-view="commission">${icon("commission")}<span>${escapeHtml(t("navCommission"))}</span>${icon("chevron")}</button>` : ""}
        ${moneyV2() && state.actor?.type==='customer'?`<button class="workspace-shortcut" type="button" id="customerFundsBtn">${icon('commission')}<span>${escapeHtml(localLabel('客户资金（NGN）','Customer funds (NGN)'))}</span>${icon('chevron')}</button><div id="customerFundsPanel" aria-live="polite"></div>`:''}
        <button class="primary-action signout" id="logoutBtn" type="button">${escapeHtml(t("signOut"))}</button>
        </aside>
      </section>`;
  }

  let customerFundsRequest=0;
  async function loadCustomerFunds(page=1,view='movements') {
    const target=app.querySelector('#customerFundsPanel'),request=++customerFundsRequest,epoch=sessionEpoch;
    if(!target)return;
    target.textContent=localLabel('正在读取本人资金…','Loading your funds…');
    try {
      const result=await api(`/mobile/customer-funds?page=${page}&view=${view}`);
      if(request!==customerFundsRequest || epoch!==sessionEpoch || !target.isConnected)return;
      const labels=[['prepayment','可用预收','Prepayment'],['reservedPrepayment','预收已冻结','Reserved prepayment'],['availableReturnBalance','可用退货余额','Return balance'],['reservedReturnBalance','退货已冻结','Reserved return balance'],['commissionBalance','佣金余额','Commission balance'],['recoveryBalance','待追偿','Recovery due']];
      const events={corrected:['已更正','Corrected'],receipt_correction:['收款登记更正','Receipt correction'],refund_correction:['退款登记更正','Refund correction'],create:['入账','Received'],opening:['期初承接','Opening balance'],use:['使用','Applied'],reverse:['更正','Reversed'],reserve:['冻结','Reserved'],release:['解除冻结','Released'],refund:['退款','Refunded'],draft:['草稿','Draft'],reserved:['待退款','Reserved'],paid:['已登记退款','Refund paid'],cancelled:['已取消','Cancelled'],recovery_offset:['抵消追偿','Recovery offset'],reserve_recovery:['抵追偿预占','Reserved for recovery'],release_recovery:['解除抵追偿预占','Recovery reservation released']};
      target.innerHTML=`<article class="me-card"><h3>${escapeHtml(localLabel('本人客户资金（NGN）','Your customer funds (NGN)'))}</h3>${labels.map(([key,cn,en])=>`<div class="me-row"><span>${escapeHtml(localLabel(cn,en))}</span><strong>${escapeHtml(currencyMoneyFor(result.summary[key],'NGN'))}</strong></div>`).join('')}</article>
        <p>${escapeHtml(localLabel('仅供查看；收款、核销和退款由工作人员办理。','View only. Staff handle receipts, applications and refunds.'))}</p>
        <button class="secondary-action" data-fund-view="movements">${escapeHtml(localLabel('资金流水','Movements'))}</button><button class="secondary-action" data-fund-view="refunds">${escapeHtml(localLabel('退款记录','Refunds'))}</button>
        ${result.rows.map(row=>{const event=events[row.event || row.status] || [row.event || row.status,row.event || row.status];return `<article class="commission-card"><strong>${escapeHtml(localLabel(...event))} · ${escapeHtml(currencyMoneyFor(row.amount,'NGN'))}</strong>${row.recoveryOffset ? `<p>${escapeHtml(localLabel('另抵消追偿','Recovery offset'))} · ${escapeHtml(currencyMoneyFor(row.recoveryOffset,'NGN'))}</p>` : ''}<p>${escapeHtml(row.sourceNo || row.refundNo || '')}</p><small>${escapeHtml(row.createdAt)}</small></article>`;}).join('') || `<p>${escapeHtml(localLabel('暂无记录','No records'))}</p>`}
        <div><button class="secondary-action" data-fund-page="${result.page-1}" ${result.page<=1?'disabled':''}>${escapeHtml(localLabel('上一页','Previous'))}</button> ${result.page}/${result.pageCount} <button class="secondary-action" data-fund-page="${result.page+1}" ${result.page>=result.pageCount?'disabled':''}>${escapeHtml(localLabel('下一页','Next'))}</button></div>`;
      target.querySelectorAll('[data-fund-view]').forEach(button=>{button.onclick=()=>loadCustomerFunds(1,button.dataset.fundView);});
      target.querySelectorAll('[data-fund-page]').forEach(button=>{button.onclick=()=>loadCustomerFunds(Number(button.dataset.fundPage),view);});
    } catch(error) {
      if(request===customerFundsRequest && epoch===sessionEpoch && target.isConnected)target.textContent=error.message;
    }
  }

  function selectOrderCustomer(customer) {
    state.selectedCustomerId = Number(customer?.id || 0);
    state.selectedCustomer = customer?.name || '';
    state.selectedCustomerInvalid = false;
    localStorage.setItem(cartStorageKey() + ':customer', JSON.stringify({id:state.selectedCustomerId,name:state.selectedCustomer}));
  }
  async function verifyOrderCustomer(customerId = state.selectedCustomerId) {
    if (!customerId) throw new Error(localLabel('请先选择客户。', 'Select a customer first.'));
    const result = await api('/mobile/customers?' + new URLSearchParams({customerId:String(customerId),page:'1',pageSize:'1'}));
    const customer = (result.customers || []).find(row => Number(row.id) === Number(customerId));
    if (!customer) {
      throw Object.assign(new Error(localLabel('所选客户已失效或无权访问，请重新选择客户。', 'The selected customer is unavailable. Select a customer again.')), {code:'MOBILE_CUSTOMER_INVALID',status:409});
    }
    return customer;
  }

  async function refreshCatalog() {
    const requestId = nextMobileRequestId("catalog");
    const cacheVersion = ++catalogRequestVersion;
    const result = await api("/mobile/catalog");
    if (!isLatestMobileRequest("catalog", requestId)) return false;
    if (!sameBinding(result, state.binding)) throw Object.assign(new Error("收单账本已变化，请重新扫码。"), { code: "MOBILE_IDENTITY_MISMATCH", status: 409 });
    if (result.actor) {
      state.actor = result.actor;
      saveSession();
    }
    const previousMeta = state.catalog?.goodsMeta || [];
    state.catalog = {
      ...result,
      goods: result.goods || [],
      goodsMeta: result.goodsMeta?.length ? result.goodsMeta : previousMeta
    };
    rememberCatalogGoods([...(result.goodsMeta || []), ...(result.goods || [])], cacheVersion);
    state.customers = result.customers || [];
    if (state.actor?.type === "customer") selectOrderCustomer(state.actor);
  }

  function rememberCatalogGoods(rows = [], version = ++catalogRequestVersion) {
    const cache = companyGoodsCache();
    for (const row of rows) {
      const id = Number(row.id); if (!id || (cache.get(id)?.version || 0) > version) continue;
      const bytes = mobileCacheBytes(row, MOBILE_GOODS_CACHE_BYTES);
      cache.delete(id);
      if (bytes <= MOBILE_GOODS_CACHE_BYTES) cache.set(id, {version, row, bytes});
    }
    const pinned = new Set(state.cart.map(row => Number(row.goodsId)));
    let bytes = [...cache.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    while (cache.size > MOBILE_GOODS_CACHE_ROWS || bytes > MOBILE_GOODS_CACHE_BYTES) {
      const id = [...cache.keys()].find(key => !pinned.has(key)) ?? cache.keys().next().value;
      bytes -= cache.get(id).bytes; cache.delete(id);
    }
    state.catalog.goods = (state.catalog.goods || []).map(row => cache.get(Number(row.id))?.row || row);
    state.catalog.goodsMeta = [...cache.values()].map(entry => entry.row);
  }

  function catalogGoodsQuery(page = 1) {
    const params = new URLSearchParams();
    params.set("page", String(page));
    params.set("pageSize", String(state.catalogPageSize || catalogPageSize));
    if (state.catalogFilter) params.set("search", state.catalogFilter);
    if (state.selectedColor) params.set("color", state.selectedColor);
    const categoryIds = categoryDescendantIds(state.selectedCategoryId);
    if (categoryIds && categoryIds.size) params.set("categoryIds", [...categoryIds].join(","));
    return params.toString();
  }

  function paintCatalogResults() {
    const container = app.querySelector("#catalogResults");
    if (!container) return;
    container.innerHTML = renderCatalogResultsHtml();
    bindCatalogResultEvents(container);
  }

  async function refreshCatalogGoodsPage({ append = false, previous = false } = {}) {
    if (!canOrder()) return;
    const nextPage = mobileWindowPage('catalog', { append, previous });
    const requestId = nextMobileRequestId("catalogGoods");
    const cacheVersion = ++catalogRequestVersion;
    state.catalogListLoading = true;
    try {
      const result = await api(`/mobile/catalog/goods?${catalogGoodsQuery(nextPage)}`);
      if (!isLatestMobileRequest("catalogGoods", requestId)) return false;
      const rows = result.goods || [];
      const window = updateMobilePageWindow('catalog', rows, { ...result, page: result.page || nextPage,
        pageSize: result.pageSize || state.catalogPageSize, total: result.total ?? rows.length }, { append, previous }, catalogGoodsQuery(1));
      state.catalogServerPaged = true;
      state.catalogPage = window.last;
      state.catalogPageSize = Number(result.pageSize || state.catalogPageSize || catalogPageSize);
      state.catalogTotal = Number(result.total || rows.length);
      state.catalogPageCount = Number(result.pageCount || Math.max(1, Math.ceil(state.catalogTotal / state.catalogPageSize)));
      state.catalogHasMore = window.hasMore;
      state.catalogColors = result.colors || [];
      state.catalog.goods = window.rows;
      rememberCatalogGoods(rows, cacheVersion);
    } catch (error) {
      if (!isLatestMobileRequest("catalogGoods", requestId)) return false;
      throw error;
    } finally {
      if (isLatestMobileRequest("catalogGoods", requestId)) state.catalogListLoading = false;
    }
    paintCatalogResults();
    return true;
  }

  async function refreshCartGoodsMeta() {
    if (canOrder() && state.cart?.length) await fetchCurrentGoods(state.cart.map(line => line.goodsId));
  }

  async function fetchCurrentGoods(ids) {
    const epoch = sessionEpoch;
    const cacheVersion = ++catalogRequestVersion;
    const rows = [];
    const unique = [...new Set(ids.map(Number).filter((id) => id > 0))];
    for (let offset = 0; offset < unique.length; offset += 30) {
      const params = new URLSearchParams({ page: "1", pageSize: "30", goodsIds: unique.slice(offset, offset + 30).join(",") });
      const result = await api(`/mobile/catalog/goods?${params}`);
      if (epoch !== sessionEpoch) throw Object.assign(new Error('Goods request belongs to an expired session'), { stale: true });
      rows.push(...(result.goods || []));
    }
    const returnedIds=new Set(rows.map((row)=>Number(row.id)));
    const requestedIds=new Set(unique);
    for (const key of ["goods","goodsMeta"]) state.catalog[key]=(state.catalog[key] || []).map((row)=>requestedIds.has(Number(row.id)) && !returnedIds.has(Number(row.id)) ? {...row,stock:0,active:false,status:"禁用"} : row);
    rememberCatalogGoods([...rows, ...unique.filter(id => !returnedIds.has(id)).map(id => ({...(goodsById(id) || {}),id,stock:0,active:false,status:"禁用"}))], cacheVersion);
    return new Map(unique.map(id => [id, goodsById(id)]).filter(([,row]) => row && row.active !== false));
  }

  async function refreshCustomers({ append = false, previous = false } = {}) {
    const nextPage = mobileWindowPage('customers', { append, previous });
    const requestId = nextMobileRequestId("customers");
    const params = new URLSearchParams();
    params.set("page", String(nextPage));
    params.set("pageSize", String(state.customerPageSize || customerPageSize));
    params.set('includeDetails', '0');
    params.set('segment', state.customerSegment || 'all');
    params.set('sort', state.customerSort || 'name');
    if (state.customerFilter) params.set("search", state.customerFilter);
    state.customerListLoading = true;
    let rows = [];
    let result = {};
    try {
      result = await api(`/mobile/customers?${params.toString()}`);
      if (!isLatestMobileRequest("customers", requestId)) return false;
      rows = (result.customers || []).map(({ recentOrders, ...row }) => ({ ...row, detailsDeferred: true }));
      const window = updateMobilePageWindow('customers', rows, { ...result, page: result.page || nextPage,
        pageSize: result.pageSize || state.customerPageSize, total: result.total ?? rows.length }, { append, previous }, JSON.stringify([state.customerFilter,state.customerSegment,state.customerSort]));
      state.customerServerPaged = true;
      state.customerPage = window.last;
      state.customerPageSize = Number(result.pageSize || state.customerPageSize || customerPageSize);
      state.customerTotal = Number(result.total ?? rows.length);
      state.customerSummary = {
        ...result.summary,
        total: Number(result.summary?.total ?? result.total ?? rows.length),
        arrearsAmount: result.summary?.arrearsAmount || 0
      };
      state.customerPageCount = Number(result.pageCount || Math.max(1, Math.ceil(state.customerTotal / state.customerPageSize)));
      state.customerHasMore = window.hasMore;
      state.customers = window.rows;
    } catch (error) {
      if (!isLatestMobileRequest("customers", requestId)) return false;
      throw error;
    } finally {
      if (isLatestMobileRequest("customers", requestId)) state.customerListLoading = false;
    }
    if (state.actor?.type === "customer") selectOrderCustomer(state.actor);
    if (state.selectedCustomerDetailId && !selectedCustomerDetailRecord()) clearSelectedCustomerDetail();
    return true;
  }

  function paintCustomerList() {
    const container = app.querySelector("#customerResults");
    if (!container) return;
    const overview = app.querySelector('#customerOverview');
    if (overview) overview.innerHTML = renderCustomerOverview();
    container.innerHTML = renderCustomerListHtml();
    bindCustomerResultEvents(container);
    bindCustomerPagingEvents(container);
  }

  function refreshCustomerPage() {
    refreshCustomers().then((applied) => {
      if (applied !== false) paintCustomerList();
    }).catch((error) => {
      setError(error);
      render();
    });
  }

  async function refreshCustomerPickerPage({ append = false, previous = false } = {}) {
    if (!canSelectOrderCustomer()) return;
    const nextPage = mobileWindowPage('customerPicker', { append, previous });
    const requestId = nextMobileRequestId("customerPicker");
    const params = new URLSearchParams();
    params.set("page", String(nextPage));
    params.set("pageSize", String(state.customerPageSize || customerPageSize));
    params.set('includeDetails', '0');
    if (state.customerPickerFilter) params.set("search", state.customerPickerFilter);
    state.customerPickerLoading = true;
    try {
      const result = await api(`/mobile/customers?${params.toString()}`);
      if (!isLatestMobileRequest("customerPicker", requestId)) return false;
      const rows = (result.customers || []).map(({ recentOrders, ...row }) => ({ ...row, detailsDeferred: true }));
      const window = updateMobilePageWindow('customerPicker', rows, { ...result, page: result.page || nextPage,
        pageSize: result.pageSize || state.customerPageSize, total: result.total ?? rows.length }, { append, previous }, state.customerPickerFilter);
      state.customerPickerPage = window.last;
      state.customerPickerTotal = Number(result.total || rows.length);
      state.customerPickerPageCount = Number(result.pageCount || Math.max(1, Math.ceil(state.customerPickerTotal / (state.customerPageSize || customerPageSize))));
      state.customerPickerHasMore = window.hasMore;
      state.customerPickerCustomers = window.rows;

    } catch (error) {
      if (!isLatestMobileRequest("customerPicker", requestId)) return false;
      throw error;
    } finally {
      if (isLatestMobileRequest("customerPicker", requestId)) state.customerPickerLoading = false;
    }
    return true;
  }

  function paintCustomerPickerList() {
    const count = app.querySelector(".customer-picker-count");
    if (count) count.textContent = t("customersCount", { count: Number(state.customerPickerTotal || state.customerPickerCustomers.length) });
    const list = app.querySelector(".customer-picker-list");
    const navigation = app.querySelector('.customer-picker-window');
    if (navigation) navigation.innerHTML = mobileWindowPrevious('customerPicker', 'loadPreviousCustomerPicker', state.customerPickerLoading);
    if (list) list.innerHTML = renderCustomerPickerListHtml();
    const oldMore = app.querySelector("#loadMoreCustomerPicker");
    if (oldMore && !state.customerPickerHasMore) oldMore.remove();
    else if (oldMore) { oldMore.disabled = Boolean(state.customerPickerLoading); oldMore.textContent = mobileWindowNextLabel('customerPicker', t('loadMoreCustomers')); }
    else if (list && state.customerPickerHasMore) {
      list.insertAdjacentHTML("afterend", `<button class="secondary-action mobile-load-more" id="loadMoreCustomerPicker" type="button" ${state.customerPickerLoading ? "disabled" : ""}>${escapeHtml(t("loadMoreCustomers"))}</button>`);
    }
    bindCustomerPickerEvents();
  }

  function refreshCustomerPickerList() {
    refreshCustomerPickerPage().then((applied) => {
      if (applied !== false) paintCustomerPickerList();
    }).catch((error) => {
      setError(error);
      render();
    });
  }

  async function refreshOrders() {
    await refreshOrderPage();
  }

  function orderListQuery(page = 1) {
    const params = new URLSearchParams();
    params.set('summaryOnly', '1');
    params.set("page", String(page));
    params.set("pageSize", String(state.orderPageSize || orderPageSize));
    if (state.orderFilter) params.set("search", state.orderFilter);
    if (state.orderStart) params.set("startDate", state.orderStart);
    if (state.orderEnd) params.set("endDate", state.orderEnd);
    return params.toString();
  }

  async function refreshOrderPage({ append = false, previous = false } = {}) {
    if (!canViewOrders()) return;
    const nextPage = mobileWindowPage('orders', { append, previous });
    const requestId = nextMobileRequestId("orders");
    state.orderListLoading = true;
    try {
      const result = await api(`/mobile/orders?${orderListQuery(nextPage)}`);
      if (!isLatestMobileRequest("orders", requestId)) return false;
      const rows = result.orders || [];
      const window = updateMobilePageWindow('orders', rows, { ...result, page: result.page || nextPage,
        pageSize: result.pageSize || state.orderPageSize, total: result.total ?? rows.length }, { append, previous }, orderListQuery(1));
      state.orderServerPaged = true;
      state.orderPage = window.last;
      state.orderPageSize = Number(result.pageSize || state.orderPageSize || orderPageSize);
      state.orderTotal = Number(result.total || rows.length);
      state.orderPageCount = Number(result.pageCount || Math.max(1, Math.ceil(state.orderTotal / state.orderPageSize)));
      state.orderHasMore = window.hasMore;
      state.orders = window.rows;
    } catch (error) {
      if (!isLatestMobileRequest("orders", requestId)) return false;
      throw error;
    } finally {
      if (isLatestMobileRequest("orders", requestId)) state.orderListLoading = false;
    }
    paintOrderList();
    return true;
  }

  async function refreshOrdersForCurrentView() {
    if (state.view === "catalog") {
      await refreshCatalogGoodsPage();
      return;
    }
    if (state.view === "orders") {
      await refreshOrderPage();
      return;
    }
    if (state.view === "commission") {
      await refreshCommissionData();
      return;
    }
    if (state.view === "customers" || state.view === "me") {
      await refreshCustomers();
    }
  }

  async function refreshCommissionData({ append = false, previous = false } = {}) {
    const month = state.commissionMonth || currentMonth();
    if (state.commissionData?.month !== month) state.commissionSelection = "";
    const nextPage = mobileWindowPage('commission', { append, previous });
    const requestId = nextMobileRequestId("commission");
    const params = new URLSearchParams();
    params.set("month", month);
    params.set("page", String(nextPage));
    params.set("pageSize", String(state.commissionPageSize || commissionPageSize));
    state.commissionLoading = true;
    let result = {};
    try {
      result = await api(`/mobile/commission?${params.toString()}`);
      if (!isLatestMobileRequest("commission", requestId)) return false;
    } catch (error) {
      if (!isLatestMobileRequest("commission", requestId)) return false;
      throw error;
    } finally {
      if (isLatestMobileRequest("commission", requestId)) state.commissionLoading = false;
    }
    const rows = result.rows || [];
    const window = updateMobilePageWindow('commission', rows, { ...result, page: result.page || nextPage,
      pageSize: result.pageSize || state.commissionPageSize, total: result.total ?? rows.length }, { append, previous }, month);
    state.commissionPage = window.last;
    state.commissionPageSize = Number(result.pageSize || state.commissionPageSize || commissionPageSize);
    state.commissionTotal = Number(result.total || rows.length);
    state.commissionPageCount = Number(result.pageCount || Math.max(1, Math.ceil(state.commissionTotal / state.commissionPageSize)));
    state.commissionHasMore = window.hasMore;
    state.commissionData = {
      month,
      rows: window.rows,
      summary: result.summary || {},
      total: state.commissionTotal,
      page: state.commissionPage,
      pageSize: state.commissionPageSize,
      pageCount: state.commissionPageCount,
      source: result.source || "",
      engine: result.engine || ""
    };
    return true;
  }

  function orderByNo(orderNo) {
    return (state.orders || []).find((order) => text(order.orderNo) === text(orderNo))
      || (text(state.orderDetail?.orderNo) === text(orderNo) ? state.orderDetail : null)
      || (state.selectedCustomerRecord?.recentOrders || []).find(order => text(order.orderNo) === text(orderNo))
      || (state.customerOrders?.rows || []).find(order => text(order.orderNo) === text(orderNo))
      || null;
  }

  async function confirmSubmitOrder() {
    if (state.loading || !canOrder()) return;
    if (pendingSubmission) return submitOrder();
    return showOrderSubmissionConfirmation();
  }

  function orderDraftSignature() {
    return JSON.stringify({owner:sessionKey(),customerId:Number(state.selectedCustomerId),
      items:state.cart.map(line=>[Number(line.goodsId),Number(line.quantity),cartQuantityDraft(line.goodsId)])
        .sort((left,right)=>left[0]-right[0])});
  }

  function submissionIntent(body) {
    return JSON.stringify({customerId:Number(body.customerId),
      items:body.items.map(item=>[Number(item.goodsId),Number(item.quantity)]).sort((a,b)=>a[0]-b[0])});
  }

  function pendingDraftUnchanged() {
    // Older pending requests have no complete draft snapshot. Preserve their
    // current draft and require explicit confirmation before any retry.
    return Boolean(pendingSubmission?.draftSignature)
      && pendingSubmission.draftSignature === orderDraftSignature();
  }

  async function showOrderSubmissionConfirmation() {
    const epoch = sessionEpoch;
    const view = state.view;
    const requestId = nextMobileRequestId('orderQuote');
    const confirmationId = nextMobileRequestId('confirmation');
    const isCurrent = () => epoch === sessionEpoch && state.view === view
      && isLatestMobileRequest('orderQuote', requestId) && isLatestMobileRequest('confirmation', confirmationId);
    const draftSignature = orderDraftSignature();
    const pendingId = pendingSubmission?.body.clientOrderId || '';
    const customerId = pendingSubmission?.body.customerId || state.selectedCustomerId;
    state.loading = true; setError(''); render();
    try {
      await refreshCatalog();
      if (!isCurrent()) return;
      const customer = await verifyOrderCustomer(customerId);
      if (!isCurrent()) return;
      const requested = pendingSubmission?.body.items || purchasableCartLines().map(item => ({goodsId:item.line.goodsId,quantity:item.quantity}));
      if (!requested.length) throw new Error(t('cartNoPurchasable'));
      await fetchCurrentGoods(requested.map(item => item.goodsId));
      if (!isCurrent()) return;
      if (!pendingSubmission && cartHasInvalidQuantity()) throw new Error(t('cartInvalidQuantity'));
      if (draftSignature !== orderDraftSignature() || pendingId !== (pendingSubmission?.body.clientOrderId || '')) throw new Error(localLabel('客户或购物车已修改，请重新核对后提交。', 'The customer or cart changed. Review the order again.'));
      const items = requested.map(item => {
        const goods = goodsById(item.goodsId);
        if (!goods || goods.active === false || Number(goods.stock) < Number(item.quantity)) throw new Error(localLabel('购物车商品已下架或库存不足，请核对数量。', 'Review unavailable items or insufficient stock.'));
        return {goodsId:Number(item.goodsId),quantity:Number(item.quantity),confirmedUnitPrice:Number(goods.price)};
      });
      const quote = {customerId:customer.id, customerName:customer.name,items,confirmedCurrency:currencyCode(),confirmedTotal:items.reduce((sum,item)=>sum+item.quantity*item.confirmedUnitPrice,0)};
      if (Number(state.selectedCustomerId) === Number(customerId)) selectOrderCustomer(customer);
      state.loading = false; render();
      const retryDetails = pendingSubmission ? '\n' + items.map(item =>
        goodsDisplayName(goodsById(item.goodsId)) + ' × ' + money(item.quantity) + ' · ' + currencyMoney(item.confirmedUnitPrice)).join('\n')
        + (!pendingDraftUnchanged() ? '\n' + localLabel('您后来修改的客户和购物车草稿会保留。', 'Your later customer selection and cart edits will be kept.') : '') : '';
      showConfirm({
        orderSubmission:true,
        title:pendingSubmission ? localLabel('核对原待确认订单', 'Review the pending order') : t('submitConfirmTitle'),
        message:companyLabel() + ' · ' + customer.name + '\n' + t('submitConfirmMessage',{count:money(items.reduce((sum,item)=>sum+item.quantity,0)),amount:currencyMoney(quote.confirmedTotal)}) + retryDetails,
        confirmText:pendingSubmission ? localLabel('确认重试原订单', 'Retry this order') : t('submitOrder'),
        onConfirm:()=>submitOrder(quote,{draftSignature,pendingId,epoch})
      });
    } catch (error) {
      if (error.stale || !isCurrent()) return;
      if (error.code === 'MOBILE_CUSTOMER_INVALID' && Number(state.selectedCustomerId) === Number(customerId)) state.selectedCustomerInvalid = true;
      state.loading=false;setError(error);render();
    } finally {
      if (epoch === sessionEpoch && isLatestMobileRequest('orderQuote', requestId) && state.loading) {
        state.loading = false;
        render();
      }
    }
  }

  function confirmRemoveCart(goodsId) {
    const item = cartDisplayLines().find((line) => Number(line.line.goodsId) === Number(goodsId));
    if (!item) return removeCart(goodsId);
    const name = item.goods?.name || item.snapshot?.name || t("unavailableLine");
    showConfirm({
      title: t("removeConfirmTitle"),
      message: t("removeConfirmMessage", { name }),
      confirmText: t("remove"),
      danger: true,
      onConfirm: () => removeCart(goodsId)
    });
  }

  async function submitOrder(quote = null, confirmation = null) {
    if (!pendingSubmission && !quote) return confirmSubmitOrder();
    const lines = purchasableCartLines();
    if ((!lines.length && !pendingSubmission) || state.loading) return;
    const epoch = sessionEpoch;
    const view = state.view;
    const confirmationId = Number(mobileRequestIds.confirmation || 0);
    state.loading = true;
    setError("");
    render();
    try {
      const retrying = Boolean(pendingSubmission);
      if (pendingSubmission && (pendingSubmission.owner !== sessionKey() || pendingSubmission.body.submissionProtocol >= 3 && !sameBinding(pendingSubmission.body, state.binding))) throw Object.assign(new Error("待确认订单属于另一家公司，请返回原入口核对。"), { code: "MOBILE_IDENTITY_MISMATCH", status: 409 });
      // A receipt wins even if prices, permissions, or the current draft have
      // changed since the original send. Never requote an already saved order.
      let result = retrying ? await api(`/mobile/order-submissions/${encodeURIComponent(pendingSubmission.body.clientOrderId)}?protocol=${pendingSubmission.body.submissionProtocol}`) : null;
      if(epoch!==sessionEpoch)return;
      if (result?.status !== "confirmed") {
        if (state.view !== view || !isLatestMobileRequest('confirmation', confirmationId)) {
          state.loading = false;
          render();
          return;
        }
        if (pendingSubmission && pendingSubmission.body.submissionProtocol !== 4) throw Object.assign(new Error(localLabel("旧版提交尚未查到结果，请在原收单电脑核对。已保留提交记录，不会自动重新下单。", "Legacy submission is not confirmed. Check the original desktop; this request will not be resubmitted.")), { code: "MOBILE_LEGACY_SUBMISSION", status: 409 });
        if (pendingSubmission && !quote && (pendingSubmission.requiresReconfirmation || !pendingDraftUnchanged())) {
          state.loading = false;
          return showOrderSubmissionConfirmation();
        }
        if (quote && (!confirmation || confirmation.epoch !== epoch
            || confirmation.pendingId !== (pendingSubmission?.body.clientOrderId || '')
            || confirmation.draftSignature !== orderDraftSignature())) {
          throw Object.assign(new Error(localLabel('客户或购物车已修改，请重新核对后提交。', 'The customer or cart changed. Review the order again.')), {code:'MOBILE_DRAFT_CHANGED',status:409});
        }
        if (!pendingSubmission) {
          pendingSubmission = {owner:sessionKey(),draftSignature:confirmation.draftSignature,
            body:{submissionProtocol:4,receiverId:state.binding.receiverId,ledgerIdentity:state.binding.ledgerIdentity,clientOrderId:createClientOrderId(),...quote}};
        } else if (quote) {
          if (submissionIntent(quote) !== submissionIntent(pendingSubmission.body)) throw Object.assign(new Error('待确认订单的客户或数量已改变，请先核对原提交。'),{code:'SUBMISSION_CONTENT_CONFLICT',status:409});
          pendingSubmission.body = {...pendingSubmission.body,...quote};
          pendingSubmission.requiresReconfirmation = false;
        }
        // Persist before sending. A storage failure must not send an unrepeatable checkout.
        localStorage.setItem(submissionKeyPrefix + sessionKey(), JSON.stringify(pendingSubmission));
        result = await api("/mobile/orders", {method:"POST",body:pendingSubmission.body});
      }
      if(epoch!==sessionEpoch)return;
      if (!result?.order?.orderNo) throw new Error(t("submissionPending"));
      const preserveDraft = !pendingDraftUnchanged();
      const submitted = new Map(pendingSubmission.body.items.map((item) => [Number(item.goodsId), Number(item.quantity)]));
      if (!result.deleted && !preserveDraft) {
        state.cart = state.cart.flatMap(line => {
          const quantity = submitted.get(Number(line.goodsId));
          if (!quantity) return [line];
          clearCartQuantityDraft(line.goodsId);
          const remaining = Math.max(0,Number(line.quantity)-quantity);
          return remaining > 0 ? [{...line,quantity:remaining}] : [];
        });
      }
      saveCart();
      localStorage.removeItem(submissionKeyPrefix + sessionKey());
      pendingSubmission = null;
      await refreshCatalog();
      if(epoch!==sessionEpoch)return;
      await refreshCustomers();
      if(epoch!==sessionEpoch)return;
      state.customerPickerOpen = false;
      state.customerPickerFilter = "";
      state.datePicker = null;
      state.view = result.deleted || preserveDraft ? "cart" : canViewOrders() ? "orders" : firstAllowedView();
      state.orderDetail = null;
      await refreshOrdersForCurrentView();
      if(epoch!==sessionEpoch)return;
      state.loading = false;
      const message = result.deleted ? t("submissionDeleted") : result.duplicate ? t("orderDuplicate") : t("orderSubmitted");
      setMessage(message + (preserveDraft ? ' ' + localLabel('您后来修改的客户和购物车草稿已保留。', 'Your later customer selection and cart edits have been kept.') : ''), {timeoutMs:result.deleted || preserveDraft ? 8000 : 3000});
      render();
      replaceCurrentMobileHistory();
    } catch (error) {
      if (error.stale || epoch !== sessionEpoch) return;
      state.loading = false;
      if (error.code === 'MOBILE_PRICE_CHANGED' || error.code === 'MOBILE_QUOTE_REQUIRED') {
        pendingSubmission.requiresReconfirmation = true;
        localStorage.setItem(submissionKeyPrefix + sessionKey(),JSON.stringify(pendingSubmission));
        try { await fetchCurrentGoods(pendingSubmission.body.items.map(item=>item.goodsId)); } catch (_) {}
        if (epoch !== sessionEpoch) return;
        const change = error.priceChange;
        if (change) error.message += ' ' + localLabel('原确认金额：','Confirmed: ') + currencyMoneyFor(change.confirmedTotal,change.confirmedCurrency) + ' → ' + currencyMoneyFor(change.total,change.currency);
      }
      if (error.code === 'MOBILE_CUSTOMER_INVALID' && Number(pendingSubmission?.body.customerId) === Number(state.selectedCustomerId)) state.selectedCustomerInvalid = true;
      if (error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status) && !["MOBILE_DRAFT_CHANGED", "MOBILE_PRICE_CHANGED", "MOBILE_QUOTE_REQUIRED", "SUBMISSION_CONTENT_CONFLICT", "MOBILE_IDENTITY_MISMATCH", "MOBILE_BINDING_REQUIRED", "MOBILE_UPGRADE_REQUIRED", "MOBILE_LEGACY_SUBMISSION"].includes(error.code)) {
        localStorage.removeItem(submissionKeyPrefix + sessionKey());
        pendingSubmission = null;
      }
      setError(error);
      render();
    }
  }

  async function confirmDeleteOrder(orderNo) {
    let order = orderByNo(orderNo);
    if (!order || state.loading) return;
    const epoch = sessionEpoch, requestId = nextMobileRequestId('deleteOrderDetail');
    const confirmationId = nextMobileRequestId('confirmation');
    const view = state.view;
    const isCurrent = () => epoch === sessionEpoch && isLatestMobileRequest('deleteOrderDetail', requestId)
      && isLatestMobileRequest('confirmation', confirmationId) && state.view === view;
    try {
      if (order.detailsDeferred) order = (await api(`/mobile/orders/${encodeURIComponent(orderNo)}`)).order;
      if (!isCurrent()) return;
      if (!order?.canDelete) { setError(order?.deleteBlockReason || localLabel('订单当前不能删除，请刷新后核对。', 'This order cannot be deleted. Refresh and review its status.')); render(); return; }
    } catch (error) { if (!error.stale && isCurrent()) { setError(error); render(); } return; }
    showConfirm({
      title: t("deleteConfirmTitle"),
      message: t("deleteConfirmMessage", { orderNo }),
      confirmText: t("delete"),
      danger: true,
      onConfirm: () => deleteOrder(orderNo)
    });
  }

  async function deleteOrder(orderNo) {
    const epoch=sessionEpoch;
    state.loading = true;
    setError("");
    render();
    try {
      await api(`/mobile/orders/${encodeURIComponent(orderNo)}`, { method: "DELETE" });
      if(epoch!==sessionEpoch)return;
      await refreshCatalog();
      if(epoch!==sessionEpoch)return;
      await refreshCustomers();
      if(epoch!==sessionEpoch)return;
      state.orderDetail = null;
      state.datePicker = null;
      await refreshOrdersForCurrentView();
      if(epoch!==sessionEpoch)return;
      state.loading = false;
      setMessage(t("deleteSuccess"), { timeoutMs: 3000 });
      render();
      replaceCurrentMobileHistory();
    } catch (error) {
      if(error.stale || epoch!==sessionEpoch)return;
      state.loading = false;
      setError(error);
      render();
    }
  }

  function confirmBuyAgain(orderNo) {
    const order = orderByNo(orderNo);
    if (!order || state.loading || !canOrder()) return;
    showConfirm({
      title: t("buyAgainConfirmTitle"),
      message: t("buyAgainConfirmMessage", { orderNo }),
      confirmText: t("buyAgain"),
      onConfirm: () => buyAgain(orderNo)
    });
  }

  async function buyAgain(orderNo) {
    if (!canOrder()) return;
    let order = orderByNo(orderNo);
    if (!order) return;
    const epoch = sessionEpoch;
    if (order.detailsDeferred) order = (await api(`/mobile/orders/${encodeURIComponent(orderNo)}`)).order;
    if (epoch !== sessionEpoch || !order || !Array.isArray(order.items)) return;
    const currentGoods = await fetchCurrentGoods((order.items || []).map((item) => item.goodsId));
    if (epoch !== sessionEpoch) return;
    let added = 0;
    let unavailable = 0;
    for (const item of order.items || []) {
      const goods = currentGoods.get(Number(item.goodsId));
      const desired = Math.max(0, Number(item.quantity || 0));
      if (!goods || Number(goods.stock || 0) <= 0) {
        addUnavailableCartLine(item, "outOfStock");
        unavailable += 1;
        continue;
      }
      const current = cartQuantity(goods.id);
      const addable = Math.max(0, Number(goods.stock || 0) - current);
      const quantity = Math.min(desired, addable);
      if (quantity <= 0) continue;
      const line = cartLine(goods.id);
      if (line) {
        line.quantity = current + quantity;
        line.snapshot = goodsCartSnapshot(goods);
        line.unavailableReason = "";
      } else {
        state.cart.push({ goodsId: Number(goods.id), quantity, snapshot: goodsCartSnapshot(goods) });
      }
      added += quantity;
    }
    saveCart();
    state.view = "cart";
    state.orderDetail = null;
    state.datePicker = null;
    disposeSharePreview();
    setMessage(t("buyAgainAdded", { count: money(added), unavailable }), { timeoutMs: 2000 });
    render();
    replaceCurrentMobileHistory();
  }

  async function signOut() {
    const token = state.token;
    resetIdentityState();
    const epoch=sessionEpoch;
    saveSession();
    renderLogin();
    clearMobileHistory();
    try {
      if (token) await api("/mobile/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    } catch (_error) {
      // Local logout must still complete if the server is unavailable or the session already expired.
    } finally {
      if(epoch!==sessionEpoch)return;
      state.token = "";
      state.actor = null;
      state.cart = [];
      state.cartQuantityDrafts = {};
      state.orderDetail = null;
      state.customerPickerOpen = false;
      state.customerPickerFilter = "";
      state.datePicker = null;
      disposeSharePreview();
      sessionStorage.removeItem(sessionStorageKey());
      localStorage.removeItem(storageKey);
      setMessage("");
      setError("");
      loginHasRendered = false;
      lastRenderedView = "";
      lastRenderedLayer = "";
      renderLogin();
      clearMobileHistory();
    }
  }

  function confirmSignOut() {
    showConfirm({
      title: t("logoutConfirmTitle"),
      message: t("logoutConfirmMessage"),
      confirmText: t("signOut"),
      danger: true,
      onConfirm: signOut
    });
  }

  function bindShellEvents() {
    app.querySelectorAll("[data-review-legacy]").forEach((button) => { button.onclick = reviewLegacyCache; });
    bindLocaleButtons();
    app.querySelectorAll("[data-confirm-submission]").forEach((button) => { button.onclick = () => submitOrder(); });
    const logout = app.querySelector("#logoutBtn");
    const customerFunds=app.querySelector('#customerFundsBtn');
    if(customerFunds)customerFunds.onclick=()=>loadCustomerFunds();
    if (logout) logout.onclick = confirmSignOut;
    const confirmCancel = app.querySelector("#confirmCancel");
    if (confirmCancel) confirmCancel.onclick = closeConfirm;
    const confirmOk = app.querySelector("#confirmOk");
    if (confirmOk) {
      const confirmation = state.confirm;
      const confirmationEpoch = sessionEpoch;
      const confirmationRequestId = mobileRequestIds.confirmation;
      let confirming = false;
      const ownsConfirmation = () => sessionEpoch === confirmationEpoch
        && isLatestMobileRequest('confirmation', confirmationRequestId);
      confirmOk.onclick = async () => {
        if (confirming || !confirmation || state.confirm !== confirmation || !ownsConfirmation()) return;
        confirming = true;
        confirmOk.disabled = true;
        const action = confirmation.onConfirm;
        return finishAfterMotion(".confirm-backdrop", async () => {
          if (state.confirm !== confirmation || !ownsConfirmation()) return;
          state.confirm = null;
          try {
            if (typeof action === "function") await action();
            else render();
            if (ownsConfirmation() && !state.confirm) replaceCurrentMobileHistory();
          } catch (error) {
            if (!ownsConfirmation() || state.confirm || error?.stale) return;
            setError(error);
            render();
            replaceCurrentMobileHistory();
          }
        });
      };
    }
    app.querySelectorAll(".bottom-nav button, [data-workspace-view]").forEach((button) => {
      button.onclick = async () => {
        const nextView = button.dataset.view || button.dataset.workspaceView;
        const hasNestedState = Boolean(state.orderDetail || state.categorySheetOpen || state.customerPickerOpen || state.datePicker || state.sharePreview || state.confirm);
        if (!nextView || (nextView === state.view && !hasNestedState)) return;
        nextMobileRequestId("orderDetail");
        nextMobileRequestId("customerDetail");
        nextMobileRequestId("deleteOrderDetail");
        nextMobileRequestId('confirmation');
        state.confirm = null;
        state.view = nextView;
        state.orderDetail = null;
        disposeSharePreview();
        if (state.view !== "customers") clearSelectedCustomerDetail();
        state.categorySheetOpen = false;
        state.cartDrawerOpen = false;
        state.customerPickerOpen = false;
      state.customerPickerFilter = "";
      state.datePicker = null;
      setError("");
        if (state.view === "catalog" || state.view === "cart" || state.view === "orders" || state.view === "commission" || state.view === "customers" || state.view === "me") {
          try {
            if (state.view === "catalog") await refreshCatalogGoodsPage();
            else if (state.view === "cart") await refreshCartGoodsMeta();
            else if (state.view === "orders") await refreshOrderPage();
            else if (state.view === "commission") await refreshCommissionData();
            if (state.view === "customers" || state.view === "me") await refreshCustomers();
          } catch (error) {
            setError(error);
          }
        }
        render();
        pushMobileHistory();
      };
    });
    bindCategorySheetEvents();
    bindDatePickerEvents();
    bindOrderShareSheetEvents();
    app.querySelectorAll("[data-open-chosen]").forEach((button) => { button.onclick = () => {
      state.cartDrawerOpen = true; render(); pushMobileHistory();
      requestAnimationFrame(() => app.querySelector(".catalog-cart [data-close-chosen]")?.focus({ preventScroll: true }));
    }; });
    app.querySelectorAll("[data-close-chosen]").forEach((button) => { button.onclick = closeChosenCart; });
  }

  function closeChosenCart() {
    if (goBackIfCurrentLayer("cartDrawer")) return;
    state.cartDrawerOpen = false; render(); replaceCurrentMobileHistory();
  }

  function bindCatalogEvents() {
    bindCartEvents();
    const categoryTrigger = app.querySelector("#openCategoryButton");
    if (categoryTrigger) categoryTrigger.onclick = () => app.querySelector("#openCategorySearch")?.click();
    app.querySelectorAll("[data-rail-category]").forEach((button) => { button.onclick = () => selectCatalogCategory(Number(button.dataset.railCategory)); });
    app.querySelectorAll("[data-clear-category]").forEach((button) => { button.onclick = () => selectCatalogCategory(0); });
    const search = app.querySelector("#catalogSearch");
    if (search) {
      search.oninput = () => {
        state.catalogFilter = search.value;
        debounceSearchRefresh(() => refreshCatalogGoodsPage().catch((error) => {
          setError(error);
          render();
        }));
      };
    }
    const refresh = app.querySelector("#refreshCatalog");
    if (refresh) {
      refresh.onclick = async () => {
        try {
          await refreshCatalog();
          await refreshCatalogGoodsPage();
          setMessage(t("productRefreshed"), { timeoutMs: 1000 });
          render();
        } catch (error) {
          setError(error);
          render();
        }
      };
    }
    const openCategory = app.querySelector("#openCategorySearch");
    if (openCategory) {
      openCategory.onclick = () => {
        state.categoryDraftId = Number(state.selectedCategoryId || 0);
        state.expandedCategoryIds = uniqueValues([
          ...(state.expandedCategoryIds || []),
          ...categoryAncestorIds(state.selectedCategoryId)
        ]).map(Number);
        state.categorySheetOpen = true;
        render();
        pushMobileHistory();
      };
    }
    app.querySelectorAll("[data-category-chip]").forEach((button) => {
      button.onclick = () => {
        state.selectedCategoryId = Number(button.dataset.categoryChip || 0);
        state.selectedColor = "";
        refreshCatalogGoodsPage().catch((error) => {
          setError(error);
          render();
        });
      };
    });
    bindCatalogResultEvents();
  }

  function bindCategorySheetEvents() {
    const cancel = app.querySelector("#cancelCategorySheet");
    const confirm = app.querySelector("#confirmCategorySheet");
    if (!cancel && !confirm) return;
    if (cancel) {
      cancel.onclick = () => {
        if (goBackIfCurrentLayer("categorySheet")) return;
        finishAfterMotion(".sheet-backdrop", () => {
          state.categorySheetOpen = false;
          render();
          replaceCurrentMobileHistory();
        });
      };
    }
    if (confirm) {
      confirm.onclick = () => {
        state.selectedCategoryId = Number(state.categoryDraftId || 0);
        refreshCatalogGoodsPage().catch((error) => { setError(error); render(); });
        replaceCurrentMobileHistory();
        if (goBackIfCurrentLayer("categorySheet")) return;
        finishAfterMotion(".sheet-backdrop", () => {
          state.categorySheetOpen = false;
          render();
          replaceCurrentMobileHistory();
        });
      };
    }
    app.querySelectorAll("[data-category-select]").forEach((button) => {
      button.onclick = () => {
        const id = Number(button.dataset.categorySelect || 0);
        state.categoryDraftId = id;
        if (button.dataset.hasChildren === "1") {
          const expanded = new Set(state.expandedCategoryIds || []);
          if (expanded.has(id)) expanded.delete(id);
          else expanded.add(id);
          state.expandedCategoryIds = [...expanded];
        }
        paintCategoryTree();
      };
    });
  }

  function bindDatePickerEvents() {
    if (!state.datePicker) return;
    const cancel = app.querySelector("#cancelDatePicker");
    if (cancel) cancel.onclick = closeDatePicker;
    const confirm = app.querySelector("#confirmDatePicker");
    if (confirm) confirm.onclick = applyDatePickerDate;
    const clear = app.querySelector("#datePickerClear");
    if (clear) clear.onclick = clearDatePickerDate;
    const today = app.querySelector("#datePickerToday");
    if (today) today.onclick = chooseTodayInDatePicker;
    const previous = app.querySelector("#datePickerPrev");
    if (previous) previous.onclick = () => moveDatePickerMonth(-1);
    const next = app.querySelector("#datePickerNext");
    if (next) next.onclick = () => moveDatePickerMonth(1);
    app.querySelectorAll("[data-date-select]").forEach((button) => {
      button.onclick = () => selectDatePickerDate(button.dataset.dateSelect);
    });
    app.querySelectorAll("[data-month-select]").forEach((button) => {
      button.onclick = () => selectDatePickerMonth(button.dataset.monthSelect);
    });
  }

  function openCustomerPicker() {
    state.customerPickerFilter = "";
    state.customerPickerCustomers = state.customers || [];
    state.customerPickerTotal = state.customerTotal || state.customerPickerCustomers.length;
    state.customerPickerPage = 1;
    state.customerPickerPageCount = state.customerPageCount || 1;
    state.customerPickerHasMore = Boolean(state.customerHasMore);
    state.customerPickerOpen = true;
    render();
    pushMobileHistory();
    refreshCustomerPickerPage().then((applied) => {
      if (applied !== false) paintCustomerPickerList();
    }).catch((error) => {
      setError(error);
      render();
    });
    window.requestAnimationFrame(() => {
      app.querySelector("#customerPickerSearch")?.focus();
    });
  }

  function closeCustomerPicker() {
    if (goBackIfCurrentLayer("customerPicker")) return;
    finishAfterMotion(".customer-picker-backdrop", () => {
      state.customerPickerOpen = false;
      state.customerPickerFilter = "";
      render();
      replaceCurrentMobileHistory();
    });
  }

  function bindCustomerPickerEvents() {
    const backdrop = app.querySelector(".customer-picker-backdrop");
    if (!backdrop) return;
    backdrop.onclick = (event) => {
      if (event.target === backdrop) closeCustomerPicker();
    };
    const cancel = app.querySelector("#cancelCustomerPicker");
    if (cancel) cancel.onclick = closeCustomerPicker;
    const search = app.querySelector("#customerPickerSearch");
    if (search) {
      search.oninput = () => {
        state.customerPickerFilter = search.value;
        debounceSearchRefresh(refreshCustomerPickerList);
      };
    }
    const loadMore = app.querySelector("#loadMoreCustomerPicker");
    bindMobileWindowPrevious(app, 'loadPreviousCustomerPicker', () => state.customerPickerLoading, refreshCustomerPickerPage, paintCustomerPickerList);
    if (loadMore) {
      loadMore.onclick = async () => {
        if (state.customerPickerLoading || !state.customerPickerHasMore) return;
        try {
          const applied = await mobilePagingFeedback(loadMore, () => refreshCustomerPickerPage({ append: true }));
          if (applied !== false) paintCustomerPickerList();
        } catch (error) {
          setError(error);
          render();
        }
      };
    }
    const list = app.querySelector(".customer-picker-list");
    if (list) {
      list.onclick = (event) => {
        const button = event.target.closest("[data-customer-select]");
        if (!button || !list.contains(button)) return;
        selectOrderCustomer(state.customerPickerCustomers.find(row => Number(row.id) === Number(button.dataset.customerId)));
        replaceCurrentMobileHistory();
        closeCustomerPicker();
      };
    }
  }

  function bindCartEvents() {
    const openCustomerPickerButton = app.querySelector("#openCustomerPicker");
    const catalogCustomerPicker = app.querySelector('#catalogCustomerPicker');
    if (catalogCustomerPicker) catalogCustomerPicker.onclick = openCustomerPicker;
    if (openCustomerPickerButton) {
      openCustomerPickerButton.onclick = openCustomerPicker;
    }
    app.querySelectorAll("[data-dec]").forEach((button) => {
      button.onclick = () => updateCart(Number(button.dataset.dec), cartQuantity(button.dataset.dec) - 1);
    });
    app.querySelectorAll("[data-inc]").forEach((button) => {
      button.onclick = () => updateCart(Number(button.dataset.inc), cartQuantity(button.dataset.inc) + 1);
    });
    app.querySelectorAll("[data-remove]").forEach((button) => {
      button.onclick = () => confirmRemoveCart(Number(button.dataset.remove));
    });
    app.querySelectorAll("[data-qty]").forEach((input) => {
      input.oninput = () => {
        setCartQuantityDraft(Number(input.dataset.qty), input.value);
        syncCartSubmitState();
      };
      input.onchange = () => commitCartQuantityInput(Number(input.dataset.qty), input.value);
    });
    const submit = app.querySelector("#submitOrder");
    if (submit) submit.onclick = confirmSubmitOrder;
    if (state.customerPickerOpen) bindCustomerPickerEvents();
  }

  function bindOrderEvents() {
    const search = app.querySelector("#orderSearch");
    if (search) {
      search.oninput = () => {
        state.orderFilter = search.value;
        debounceSearchRefresh(refreshOrderList);
      };
    }
    app.querySelectorAll("[data-order-date-target]").forEach((button) => {
      button.onclick = () => openOrderDatePicker(button.dataset.orderDateTarget);
    });
    const refresh = app.querySelector("#refreshOrders");
    if (refresh) {
      refresh.onclick = async () => {
        try {
          await refreshOrderPage();
          setMessage(t("orderRefreshed"), { timeoutMs: 1000 });
          render();
        } catch (error) {
          setError(error);
          render();
        }
      };
    }
    bindOrderResultEvents();
    bindOrderListPagingEvents();
    const back = app.querySelector("#backOrders");
    if (back) {
      back.onclick = () => {
        goBackIfCurrentHistoryState(
          (current) => Boolean(current.orderNo),
          () => {
            state.orderDetail = null;
            disposeSharePreview();
            render();
            replaceCurrentMobileHistory();
          }
        );
      };
    }
    const share = app.querySelector("#shareOrderImage");
    if (share) share.onclick = () => shareOrderImage(state.orderDetail);
  }

  function bindCustomerEvents() {
    const info=app.querySelector('.customer-info'), customerId=Number(state.selectedCustomerDetailId);
    if(info)info.ontoggle=()=>{if(app.contains(info) && customerId===Number(state.selectedCustomerDetailId)){state.customerInfoExpanded=info.open;replaceCurrentMobileHistory();}};
    const sortMenu=app.querySelector('.customer-sort-menu');
    if(sortMenu)sortMenu.onkeydown=event=>{if(event.key==='Escape'){event.preventDefault();sortMenu.open=false;sortMenu.querySelector('summary')?.focus();}};
    app.querySelectorAll('[data-customer-segment],[data-customer-sort]').forEach(button => {
      button.onclick = async () => {
        if (button.dataset.customerSegment) state.customerSegment = button.dataset.customerSegment;
        if (button.dataset.customerSort) state.customerSort = button.dataset.customerSort;
        // Start the new query immediately so an old page cannot win a filter change.
        const pending = refreshCustomers();
        render();
        try { if (await pending !== false) paintCustomerList(); } catch (error) { if (!error.stale) { setError(error); render(); } }
      };
    });
    const search = app.querySelector("#customerSearch");
    if (search) {
      search.oninput = () => {
        state.customerFilter = search.value;
        debounceSearchRefresh(refreshCustomerList);
      };
    }
    const refresh = app.querySelector("#refreshCustomers");
    if (refresh) {
      refresh.onclick = async () => {
        try {
          await refreshCustomers();
          setMessage(t("customerRefreshed"), { timeoutMs: 1000 });
          render();
        } catch (error) {
          setError(error);
          render();
        }
      };
    }
    bindCustomerResultEvents();
    bindCustomerPagingEvents();
    const back = app.querySelector("#backCustomers");
    if (back) {
      back.onclick = () => {
        goBackIfCurrentHistoryState(
          (current) => Boolean(current.selectedCustomerName) && !current.orderNo,
          () => {
            clearSelectedCustomerDetail();
            render();
            replaceCurrentMobileHistory();
          }
        );
      };
    }
    const orderForCustomer = app.querySelector("#orderForCustomer");
    if (orderForCustomer) {
      orderForCustomer.onclick = selectOrderForCustomerDetail;
    }
    app.querySelectorAll('[data-customer-order-segment]').forEach(button => {
      button.onclick = () => { state.customerOrders.segment = button.dataset.customerOrderSegment; refreshCustomerOrders(1); render(); };
    });
    bindCustomerOrderPagingEvents();
    if (state.selectedCustomerDetailId && !state.orderDetail && canViewOrders() && state.customerOrders.customerId !== Number(state.selectedCustomerDetailId)) refreshCustomerOrders(state.customerOrders.page || 1);
    bindOrderEvents();
  }

  function bindCustomerOrderPagingEvents(root = app) {
    root.querySelectorAll('[data-customer-orders-page]').forEach(button => { button.onclick = () => refreshCustomerOrders(Number(button.dataset.customerOrdersPage)); });
    root.querySelectorAll('[data-refresh-customer-orders]').forEach(button => { button.onclick = () => refreshCustomerOrders(state.customerOrders.page); });
  }

  async function refreshCustomerOrders(page = 1) {
    const customerId = Number(state.selectedCustomerDetailId), epoch = sessionEpoch, segment = state.customerOrders.segment;
    if (!customerId || state.view !== 'customers' || !canViewOrders()) return;
    const requestId = nextMobileRequestId('customerOrders');
    const current = () => epoch === sessionEpoch && isLatestMobileRequest('customerOrders',requestId)
      && state.view === 'customers' && customerId === Number(state.selectedCustomerDetailId) && segment === state.customerOrders.segment && canViewOrders();
    state.customerOrders = { ...state.customerOrders, customerId, loading: true, error: '' };
    paintCustomerOrders();
    try {
      const params = new URLSearchParams({ customerId: String(customerId), summaryOnly: '1', page: String(page), pageSize: '20', customerOrderStatus: segment });
      const result = await api(`/mobile/orders?${params}`);
      if (!current()) return;
      state.customerOrders = { customerId, segment, rows: result.orders || [], total: Number(result.total ?? (result.orders || []).length),
        page: Number(result.page || 1), pageCount: Number(result.pageCount || 1), loading: false, error: '' };
      if (!state.orderDetail) replaceCurrentMobileHistory();
    } catch (error) {
      if (!current() || error.stale) return;
      state.customerOrders = { ...state.customerOrders, rows: [], loading: false, error: text(error.message || error) };
    } finally {
      if (epoch === sessionEpoch && isLatestMobileRequest('customerOrders',requestId) && customerId === Number(state.selectedCustomerDetailId) && state.view !== 'customers') {
        state.customerOrders = { ...state.customerOrders, customerId: 0, loading: false };
      }
    }
    if (current()) paintCustomerOrders();
  }

  function paintCustomerOrders() {
    const container = app.querySelector('#customerOrderResults');
    if (!container) return;
    container.innerHTML = renderCustomerOrderResults();
    bindCustomerOrderPagingEvents(container);
    bindOrderResultEvents(container);
  }

  async function selectOrderForCustomerDetail() {
    return selectOrderForCustomerId(Number(state.selectedCustomerDetailId));
  }

  async function selectOrderForCustomerId(customerId) {
    const epoch = sessionEpoch, selectedId = Number(state.selectedCustomerDetailId || 0);
    if (!canOrder() || !Number.isSafeInteger(customerId) || customerId <= 0) return;
    const requestId = nextMobileRequestId('customerDetailOrder');
    const isCurrent = () => epoch === sessionEpoch && isLatestMobileRequest('customerDetailOrder', requestId)
      && selectedId === Number(state.selectedCustomerDetailId || 0) && state.view === 'customers';
    try {
      const customer = await verifyOrderCustomer(customerId);
      if (!isCurrent()) return;
      selectOrderCustomer(customer);
      clearSelectedCustomerDetail();
      state.view = state.cart.length ? "cart" : "catalog";
      render(); pushMobileHistory();
    } catch (error) {
      if (!error.stale && isCurrent()) {
        if (error.code === 'MOBILE_CUSTOMER_INVALID') clearSelectedCustomerDetail();
        setError(error); render();
      }
    }
  }

  function bindCommissionEvents() {
    app.querySelectorAll("[data-commission-row]").forEach((button) => { button.onclick = () => {
      const row = state.commissionData?.rows?.[Number(button.dataset.commissionRow)];
      if (row) { state.commissionSelection = commissionRowKey(row); render(); }
    }; });
    app.querySelector("[data-commission-close]")?.addEventListener("click", () => { state.commissionSelection = ""; render(); });
    const month = app.querySelector("#commissionMonth");
    if (month) {
      month.onclick = () => openMonthPicker("commissionMonth");
    }
    const refresh = app.querySelector("#refreshCommission");
    if (refresh) {
      refresh.onclick = async () => {
        try {
          const applied = await refreshCommissionData();
          if (applied !== false) {
            setMessage(t("commissionRefreshed"), { timeoutMs: 1000 });
            render();
          }
        } catch (error) {
          setError(error);
          render();
        }
      };
    }
    const loadMore = app.querySelector("#loadMoreCommission");
    bindMobileWindowPrevious(app, 'loadPreviousCommission', () => state.commissionLoading, refreshCommissionData, render);
    if (loadMore) {
      loadMore.onclick = async () => {
        if (state.commissionLoading || !state.commissionHasMore) return;
        try {
          const applied = await mobilePagingFeedback(loadMore, () => refreshCommissionData({ append: true }));
          if (applied !== false) render();
        } catch (error) {
          setError(error);
          render();
        }
      };
    }
  }

  function focusedControlSnapshot(root) {
    const active = document.activeElement;
    if (!active || !root?.contains(active)) return null;
    const selector = active.id
      ? `#${CSS.escape(active.id)}`
      : active.name ? `[name="${CSS.escape(active.name)}"]` : active.dataset.qty ? `[data-qty="${CSS.escape(active.dataset.qty)}"]` : "";
    if (!selector) return null;
    return {
      selector,
      start: typeof active.selectionStart === "number" ? active.selectionStart : null,
      end: typeof active.selectionEnd === "number" ? active.selectionEnd : null
    };
  }

  function restoreFocusedControl(root, snapshot) {
    if (!root || !snapshot?.selector) return;
    const target = root.querySelector(snapshot.selector);
    if (!target) return;
    target.focus({ preventScroll: true });
    if (snapshot.start !== null && typeof target.setSelectionRange === "function") {
      const length = text(target.value).length;
      target.setSelectionRange(Math.min(snapshot.start, length), Math.min(snapshot.end ?? snapshot.start, length));
    }
  }

  function patchCurrentMobileView(nextShellHtml) {
    const currentShell = app.firstElementChild?.classList.contains("app-shell") ? app.firstElementChild : null;
    const currentContent = currentShell?.querySelector(".content");
    const currentNav = currentShell?.querySelector(".bottom-nav");
    if (!currentShell || !currentContent || !currentNav) return false;
    const template = document.createElement("template");
    template.innerHTML = nextShellHtml.trim();
    const nextShell = template.content.firstElementChild?.classList.contains("app-shell") ? template.content.firstElementChild : null;
    const nextContent = nextShell?.querySelector(".content");
    const nextNav = nextShell?.querySelector(".bottom-nav");
    if (!nextContent || !nextNav) return false;
    const focus = focusedControlSnapshot(currentContent);
    const contentScrollTop = currentContent.scrollTop;
    const contentScrollLeft = currentContent.scrollLeft;
    currentContent.className = nextContent.className;
    currentContent.dataset.view = nextContent.dataset.view || "";
    currentContent.innerHTML = nextContent.innerHTML;
    currentContent.scrollTop = contentScrollTop;
    currentContent.scrollLeft = contentScrollLeft;
    currentNav.innerHTML = nextNav.innerHTML;
    currentShell.dataset.layout = nextShell.dataset.layout;
    const currentHeader = currentShell.querySelector(".workspace-head");
    const nextHeader = nextShell.querySelector(".workspace-head");
    if (currentHeader && nextHeader) currentHeader.innerHTML = nextHeader.innerHTML;
    restoreFocusedControl(currentContent, focus);
    return true;
  }

  function render() {
    const renderGeneration = ++mobileRenderGeneration;
    const renderEpoch = sessionEpoch;
    const ownsRender = () => renderGeneration === mobileRenderGeneration && renderEpoch === sessionEpoch;
    if (!state.actor || !state.token) {
      renderLogin();
      return;
    }
    ensureAllowedView();
    rememberPaneScroll();
    const preservedFocus = focusedControlSnapshot(app);
    const renderView = state.view;
    const renderLayer = currentHistoryLayer();
    const renderDepth = currentContentDepth();
    const viewChanged = Boolean(lastRenderedView && lastRenderedView !== renderView);
    const depthChanged = Boolean(lastRenderedView && lastRenderedView === renderView && lastRenderedDepth !== renderDepth);
    const transitionKind = viewChanged
      ? "peer"
      : depthChanged && (mobileViewDirection < 0 || !renderDepth && lastRenderedDepth)
        ? "back"
        : depthChanged
          ? "forward"
          : "peer";
    const shouldAnimateView = motionEnabled() && !pendingPaneTransfer && (viewChanged || depthChanged);
    const shouldAnimateSummary = shouldAnimateView && viewChanged && renderView === "commission";
    const shouldAnimateLayer = motionEnabled() && renderLayer && renderLayer !== lastRenderedLayer;
    cancelMobileSummaryMotion();
    let body = "";
    if (state.view === "cart") body = renderCart();
    else if (state.view === "orders") body = renderOrders();
    else if (state.view === "customers") body = renderCustomers();
    else if (state.view === "commission") body = renderCommission({ pendingSummary: shouldAnimateSummary });
    else if (state.view === "me") body = renderMe();
    else body = renderCatalog();
    const direction = mobileViewDirection;
    const shellHtml = shell(body, { animateView: shouldAnimateView, direction, kind: transitionKind });
    const useNativeViewTransition = shouldAnimateView
      && !isLandscape()
      && motionEnabled()
      && typeof document.startViewTransition === "function";
    let cleanupViewMotion = () => {};
    const startSummaryMotion = () => {
      if (!ownsRender()) return;
      const summary = app.querySelector(".motion-summary-group.motion-summary-pending");
      if (shouldAnimateSummary) enterMobileSummary(summary);
      else summary?.classList.remove("motion-summary-pending", "motion-summary-revealing");
    };
    const commitRender = () => {
      if (!ownsRender()) return;
      const patchedCurrentView = lastRenderedView === renderView
        && lastRenderedLayer === renderLayer
        && patchCurrentMobileView(shellHtml);
      if (!patchedCurrentView) app.innerHTML = shellHtml;
      restorePaneScroll();
      restorePrimaryPane();
      if (lastRenderedView === renderView) restoreFocusedControl(app, preservedFocus);
      cleanupViewMotion = scheduleMobileViewMotionCleanup(shouldAnimateView, transitionKind);
      if (shouldAnimateLayer) {
        const layer = app.querySelector(".sheet-backdrop, .confirm-backdrop");
        if (window.BusinessUIMotion?.enterBackdrop && window.BusinessUIMotion?.enterLayer) {
          window.BusinessUIMotion.enterBackdrop(layer);
          window.BusinessUIMotion.enterLayer(layer?.firstElementChild, { type: layer?.classList.contains("sheet-backdrop") ? "bottom-sheet" : "dialog" });
        } else {
          layer?.classList.add("is-entering");
        }
      }
      bindShellEvents();
      if (state.view === "cart") bindCartEvents();
      else if (state.view === "orders") bindOrderEvents();
      else if (state.view === "customers") bindCustomerEvents();
      else if (state.view === "commission") bindCommissionEvents();
      else if (state.view === "catalog") bindCatalogEvents();
      bindBottomSheetDrag();
      updateCategoryNameMarquees();
      renderCategoryFlyouts();
    };
    if (useNativeViewTransition && window.BusinessUIMotion?.transitionView) {
      window.BusinessUIMotion.transitionView(commitRender, {
        direction,
        kind: transitionKind,
        onReady: startSummaryMotion
      }).finally(() => { if (ownsRender()) cleanupViewMotion(); });
    } else {
      commitRender();
      startSummaryMotion();
    }
    lastRenderedView = renderView;
    lastRenderedLayer = renderLayer;
    lastRenderedDepth = renderDepth;
    mobileViewDirection = 1;
    pendingCartBadgeMotion = false;
    pendingCartLineMotionId = "";
  }

  function rememberPaneScroll() {
    const view = lastRenderedView || state.view;
    app.querySelectorAll(".content, [data-pane-scroll]").forEach((node) => {
      const key = `${view}:${node.dataset.paneScroll || 'content:' + lastRenderedDepth}`;
      paneScrollPositions.set(key, { top: node.scrollTop, left: node.scrollLeft });
    });
    while (paneScrollPositions.size > 128) paneScrollPositions.delete(paneScrollPositions.keys().next().value);
  }

  function primaryScrollPane() {
    if (state.view === "cart") return app.querySelector(".cart-lines");
    if (!isLandscape()) return app.querySelector(".content");
    const selector = state.view === "catalog" ? "#catalogResults"
      : state.view === "orders" || state.view === "customers" ? state.orderDetail || state.selectedCustomerDetail ? ".detail-pane" : ".list-pane"
      : state.view === "commission" ? state.commissionSelection ? ".commission-inspector" : ".commission-records"
      : state.view === "me" ? ".me-screen" : ".content";
    return app.querySelector(selector);
  }

  function capturePrimaryPane() {
    const pane = primaryScrollPane();
    if (!pane) return null;
    const top = pane.getBoundingClientRect().top + (pane.id === "catalogResults" ? pane.querySelector(".color-row")?.getBoundingClientRect().height || 0 : 0);
    const row = [...pane.querySelectorAll("[data-mobile-row]")].find((node) => node.getBoundingClientRect().bottom > top);
    return { top: pane.scrollTop, key: row?.dataset.mobileRow, offset: row ? row.getBoundingClientRect().top - top : 0 };
  }

  function restorePrimaryPane() {
    if (!pendingPaneTransfer) return;
    const saved = pendingPaneTransfer; pendingPaneTransfer = null;
    const pane = primaryScrollPane();
    if (!pane) return;
    pane.scrollTop = saved.top;
    const row = [...pane.querySelectorAll("[data-mobile-row]")].find((node) => node.dataset.mobileRow === saved.key);
    if (row) {
      const top = pane.getBoundingClientRect().top + (pane.id === "catalogResults" ? pane.querySelector(".color-row")?.getBoundingClientRect().height || 0 : 0);
      pane.scrollTop += row.getBoundingClientRect().top - top - saved.offset;
    }
  }

  function restorePaneScroll() {
    app.querySelectorAll(".content, [data-pane-scroll]").forEach((node) => {
      const key = `${state.view}:${node.dataset.paneScroll || 'content:' + currentContentDepth()}`;
      const scroll = paneScrollPositions.get(key);
      if (scroll) { node.scrollTop = scroll.top; node.scrollLeft = scroll.left; }
    });
  }

  function updateMobileLayout() {
    const width = window.innerWidth;
    const nextOrientation = String(screen.orientation?.angle ?? window.orientation ?? "");
    const editing = document.activeElement?.matches("input, textarea, select");
    if (editing && width === layoutWidth && nextOrientation === orientationKey) return;
    const nextLandscape = width >= 568 && width > window.innerHeight;
    const nextWide = nextLandscape && width >= 1180;
    layoutWidth = width; orientationKey = nextOrientation;
    if (nextLandscape === landscapeLayout && nextWide === wideLayout) return;
    pendingPaneTransfer = capturePrimaryPane();
    landscapeLayout = nextLandscape; wideLayout = nextWide;
    document.documentElement.dataset.mobileLayout = nextLandscape ? "landscape" : "portrait";
    if (!nextLandscape || nextWide) state.cartDrawerOpen = false;
    if (state.token && state.actor) render();
  }

  document.addEventListener("pointerdown", (event) => { if (state.categoryFlyoutPath.length && !event.target.closest(".category-flyout-layer, .catalog-category-rail")) { state.categoryFlyoutPath = []; renderCategoryFlyouts(); } });
  window.addEventListener("resize", updateMobileLayout);
  window.addEventListener("resize", () => requestAnimationFrame(() => updateCategoryNameMarquees()));
  screen.orientation?.addEventListener?.("change", updateMobileLayout);
  app.addEventListener('pointerdown',event=>{
    const menu=app.querySelector('.customer-sort-menu[open]');
    if(menu && !menu.contains(event.target))menu.open=false;
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.categoryFlyoutPath.length) { state.categoryFlyoutPath = []; renderCategoryFlyouts(); }
    if (!state.cartDrawerOpen || wideLayout || state.customerPickerOpen || state.confirm || state.datePicker) return;
    if (event.key === "Escape") { event.preventDefault(); closeChosenCart(); }
    if (event.key === "Tab") {
      const controls = [...(app.querySelector(".catalog-cart")?.querySelectorAll("button:not(:disabled), input, select") || [])].filter((node) => node.getClientRects().length);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  });

  async function boot() {
    if (!(await loadPublicConfig())) { renderLogin(); return; }
    loadSession();
    if (!state.token || !state.actor) {
      renderLogin();
      return;
    }
    try {
      await refreshCatalog();
      await refreshCustomers();
      if (state.actor.type === "customer") selectOrderCustomer(state.actor);
      state.view = firstAllowedView();
      await refreshOrdersForCurrentView();
      clearSelectedCustomerDetail();
      loadCart();
      await refreshCartGoodsMeta();
      replaceMobileHistory();
      render();
    } catch (error) {
      if (error.stale) return;
      resetIdentityState();
      state.token = "";
      state.actor = null;
      sessionStorage.removeItem(sessionStorageKey());
      localStorage.removeItem(storageKey);
      if (error.status === 401) setErrorKey("loginExpired");
      else setError(error);
      renderLogin();
    }
  }

  syncDocumentLocale();
  boot();
})();
