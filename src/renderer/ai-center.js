(function () {
  const runtime = {
    mounted: false,
    root: null,
    canConfigure: false,
    canRestock: false,
    canDocuments: false,
    conversations: [],
    messages: [],
    providers: [],
    selectedProviderId: "",
    models: [],
    routes: [],
    catalog: { providers: [], models: [] },
    reminders: [], reminderFilters:{type:"",risk:""},
    providerEditorVersion:0, providerDrafts:new Map(), documentVersion:0, documentJobs:new Map(), documentChoices:new Map(),
    restock: [],
    activeConversationId: "",
    activeTab: "chat",
    activeRequestId: "",
    streamText: "",
    toolEvents: [],
    businessScope: null,
    modelSelectionExplicit: false,
    modelSelectControl: null,
    reasoningSelectControl: null,
    reasoningEffort: ["low", "medium", "high"].includes(localStorage.getItem("businessManagerAiReasoningEffort")) ? localStorage.getItem("businessManagerAiReasoningEffort") : "auto",
    unsubscribeStream: null,
    views: new Map(), currentView: null, request: null, actorKey: "", sidebarCollapsed: false,
    mountVersion: 0, tabVersion: 0
  };
  const AI_TAB_ORDER = ["chat", "reminders", "restock", "documents", "config", "tutorial"];

  const api = () => window.desktopAPI?.ai;
  const escapeText = (value) => String(value ?? "");

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = escapeText(text);
    return node;
  }

  function button(label, className, handler) {
    const node = el("button", className, label);
    node.type = "button";
    node.onclick = handler;
    return node;
  }

  function notify(message, tone = "info") {
    const bar = runtime.root?.querySelector(".ai-inline-notice");
    if (!bar) return;
    bar.textContent = escapeText(message);
    bar.dataset.tone = tone;
    bar.hidden = false;
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => { bar.hidden = true; }, 4000);
  }

  function errorText(error) {
    return String(error?.message || error || "操作失败")
      .replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/i, "")
      .replace(/^Error:\s*/i, "").replace(/^[A-Z0-9_]+:\s*/, "");
  }

  function modelHealthLabel(status) {
    return ({healthy:"正常",partial:"部分可用",failed:"检测未通过",cooldown:"冷却中",disabled:"已禁用"})[status] || "未检测";
  }

  function confirmAction(message, options = {}) {
    if (typeof window.appConfirm === "function") return Promise.resolve(window.appConfirm(message, options));
    return Promise.resolve(false);
  }

  function appendInlineMarkdown(container, source) {
    const value = String(source || "");
    const pattern = /(\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`|\*([^*\n]+)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g;
    let cursor = 0;
    let match;
    while ((match = pattern.exec(value))) {
      if (match.index > cursor) container.appendChild(document.createTextNode(value.slice(cursor, match.index)));
      if (match[2] !== undefined || match[3] !== undefined) container.appendChild(el("strong", "", match[2] ?? match[3]));
      else if (match[4] !== undefined) container.appendChild(el("code", "ai-inline-code", match[4]));
      else if (match[6] !== undefined) {
        const link = el("a", "", match[6]);
        link.href = match[7]; link.target = "_blank"; link.rel = "noopener noreferrer";
        container.appendChild(link);
      } else container.appendChild(el("em", "", match[5]));
      cursor = pattern.lastIndex;
    }
    if (cursor < value.length) container.appendChild(document.createTextNode(value.slice(cursor)));
  }

  function splitMarkdownTableRow(value) {
    const source = String(value || "").replace(/^\||\|$/g, "");
    const cells = [];
    let cell = "";
    let escaped = false;
    for (const char of source) {
      if (escaped) {
        cell += char === "|" ? "|" : `\\${char}`;
        escaped = false;
      } else if (char === "\\") escaped = true;
      else if (char === "|") { cells.push(cell.trim()); cell = ""; }
      else cell += char;
    }
    if (escaped) cell += "\\";
    cells.push(cell.trim());
    return cells;
  }

  function normalizeMarkdownProse(source) {
    // Preserve the model's whitespace and numbers; only normalize line endings.
    return String(source || "").replace(/\r\n?/g, "\n");
  }

  function renderSafeMarkdown(container, source) {
    const lines = normalizeMarkdownProse(source).split("\n");
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      if (/^\s*```/.test(line)) {
        const code = [];
        index += 1;
        while (index < lines.length && !/^\s*```/.test(lines[index])) code.push(lines[index++]);
        container.appendChild(el("pre", "ai-markdown-code", code.join("\n")));
      } else if (/^\s*>\s?/.test(line)) {
        const quote = el("blockquote", "ai-markdown-quote");
        const quoted = [];
        while (index < lines.length && /^\s*>\s?/.test(lines[index])) quoted.push(lines[index++].replace(/^\s*>\s?/, ""));
        renderSafeMarkdown(quote, quoted.join("\n"));
        container.appendChild(quote);
        continue;
      } else if (/^\s*---+\s*$/.test(line)) {
        container.appendChild(document.createElement("hr"));
      } else if (/^#{1,6}\s+/.test(line)) {
        const level = line.match(/^#+/)[0].length;
        const heading = el(`h${Math.min(4, level + 1)}`, "ai-markdown-heading");
        appendInlineMarkdown(heading, line.replace(/^#{1,6}\s+/, ""));
        container.appendChild(heading);
      } else if (/^\s*[-+*]\s+\S/.test(line)) {
        const list = document.createElement("ul");
        while (index < lines.length && /^\s*[-+*]\s+\S/.test(lines[index])) {
          const item = document.createElement("li");
          appendInlineMarkdown(item, lines[index++].replace(/^\s*[-+*]\s+/, ""));
          list.appendChild(item);
        }
        container.appendChild(list);
        continue;
      } else if (/^\s*\d+[.)]\s+/.test(line)) {
        const match = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
        const item = el("div", "ai-numbered-item");
        item.appendChild(el("span", "ai-numbered-badge", match[1]));
        const content = el("div", "ai-numbered-content");
        appendInlineMarkdown(content, match[2]);
        item.appendChild(content);
        container.appendChild(item);
      } else if (line.includes("|") && index + 1 < lines.length && /^\s*\|?\s*:?-+/.test(lines[index + 1])) {
        const split = splitMarkdownTableRow;
        const tableWrap = el("div", "ai-markdown-table-wrap");
        const table = document.createElement("table");
        const headers = split(line);
        if (headers.length > 4) tableWrap.classList.add("ai-markdown-table-stack");
        const head = document.createElement("thead");
        const headRow = document.createElement("tr");
        headers.forEach((cell) => { const node = document.createElement("th"); appendInlineMarkdown(node, cell); headRow.appendChild(node); });
        head.appendChild(headRow); table.appendChild(head);
        index += 2;
        const body = document.createElement("tbody");
        while (index < lines.length && lines[index].includes("|")) {
          const row = document.createElement("tr");
          split(lines[index++]).forEach((cell, cellIndex) => { const node = document.createElement("td"); node.dataset.label = headers[cellIndex] || `字段${cellIndex + 1}`; appendInlineMarkdown(node, cell); row.appendChild(node); });
          body.appendChild(row);
        }
        table.appendChild(body); tableWrap.appendChild(table); container.appendChild(tableWrap);
        continue;
      } else if (line.trim()) {
        const paragraph = document.createElement("p");
        appendInlineMarkdown(paragraph, line.trim());
        container.appendChild(paragraph);
      }
      index += 1;
    }
  }

  function modelUniqueId(model) {
    return model.uniqueId || `${model.providerId}::${model.modelId}`;
  }

  function aiModuleLabel(module) {
    return ({
      sampleRegister: "样品登记", sampleItemDetails: "样品明细", paymentFlowDetails: "付款流水", returnService: "退货记录",
      orderItemDetails: "订单商品明细", stockHistory: "库存历史", goodsPriceHistory: "商品价格历史", commissionLedger: "客户佣金分户账",
      orderMoney: "待收款订单",
      arrearsOrder: "欠款订单",
      orderManage: "销售订单",
      dailySales: "每日销售",
      merchandisingStats: "商品销量",
      restockRecommendations: "确定性补货建议",
      inventoryWarn: "库存预警",
      inventorySituation: "库存情况",
      customerArrears: "客户欠款",
      customerAccounts: "客户账目",
      commissionStats: "客户佣金",
      salesRepStats: "销售提成"
    }[module] || "业务数据");
  }

  function newView(id = "") {
    const key = id || "draft:" + cryptoId();
    const view = { key, id, messages: [], draft: "", attachments: [], dataPolicy: "summary", modelId: "", explicitModel: false,
      reasoning: runtime.reasoningEffort, follow: true, scrollTop: 0, loaded: !id };
    runtime.views.set(key, view);
    return view;
  }

  function currentView() { return runtime.currentView ||= newView(); }

  function rememberComposer() {
    const input = runtime.root?.querySelector("#aiPromptInput");
    if (input) currentView().draft = input.value;
  }

  function selectedModelId() {
    return currentView().modelId || (runtime.models[0] && modelUniqueId(runtime.models[0])) || "";
  }

  function renderShell() {
    runtime.root.innerHTML = [
      '<div class="ai-center-shell ai-workspace">',
      '<div class="ai-inline-notice" role="status" hidden></div>',
      '<button class="ai-conversation-scrim" type="button" aria-label="关闭会话目录"></button>',
      '<aside class="ai-conversation-pane">',
      '<div class="ai-pane-heading"><h2>业务助手</h2><button type="button" class="ai-icon-button" id="aiNewConversation" title="新建会话" aria-label="新建会话">＋</button></div>',
      '<label class="ai-search"><input id="aiConversationSearch" aria-label="搜索历史会话" placeholder="搜索会话"></label>',
      '<div class="ai-conversation-list" id="aiConversationList"></div>',
      '<div class="ai-retention-note">本机保存 · 保留 90 天</div></aside>',
      '<section class="ai-main-pane"><div class="ai-top-tabs" id="aiTopTabs">',
      '<button type="button" id="aiToggleConversations" aria-label="展开或收起会话目录" title="会话目录"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg></button>',
      '<button type="button" data-tab="chat">对话</button><button type="button" data-tab="reminders">提醒</button>',
      '<button type="button" data-tab="restock">补货建议</button><button type="button" data-tab="documents">清单识别</button>',
      '<button type="button" data-tab="config" class="ai-config-tab">模型配置</button><button type="button" data-tab="tutorial">使用教程</button></div>',
      '<div class="ai-tab-content" id="aiTabContent"></div></section></div>'
    ].join("");
    const shell = runtime.root.querySelector(".ai-workspace");
    shell.classList.toggle("is-collapsed", runtime.sidebarCollapsed);
    runtime.root.querySelector("#aiNewConversation").onclick = () => openConversation("");
    runtime.root.querySelector("#aiConversationSearch").oninput = renderConversationList;
    runtime.root.querySelector("#aiToggleConversations").onclick = () => {
      runtime.sidebarCollapsed = !runtime.sidebarCollapsed;
      shell.classList.toggle("is-collapsed", runtime.sidebarCollapsed);
      shell.classList.toggle("sidebar-open");
    };
    runtime.root.querySelector(".ai-conversation-scrim").onclick = () => shell.classList.remove("sidebar-open");
    runtime.root.querySelectorAll("#aiTopTabs [data-tab]").forEach((tab) => { tab.onclick = () => switchTab(tab.dataset.tab); });
    if (!runtime.canConfigure) runtime.root.querySelector(".ai-config-tab").hidden = true;
    if (!runtime.canRestock) runtime.root.querySelector('[data-tab="restock"]').hidden = true;
    if (!runtime.canDocuments) runtime.root.querySelector('[data-tab="documents"]').hidden = true;
  }

  async function switchTab(tab, { remember = true } = {}) {
    if (!runtime.mounted || !runtime.root) return;
    if (tab === "config" && !runtime.canConfigure) return notify("当前角色没有AI模型配置权限。", "warning");
    if (remember) rememberComposer();
    const previousTab = runtime.activeTab;
    const root = runtime.root, version = runtime.mountVersion;
    window.disposeSmartControls?.(root.querySelector("#aiTabContent"));
    runtime.tabVersion += 1;
    runtime.activeTab = tab;
    runtime.root.querySelector("#aiTabContent")?.classList.remove("is-provider-editing");
    runtime.root.querySelector(".ai-center-shell")?.classList.toggle("ai-chat-layout", tab === "chat");
    runtime.root.querySelectorAll("#aiTopTabs [data-tab]").forEach((node) => node.classList.toggle("active", node.dataset.tab === tab));
    const renderTab = ({ chat: renderChat, reminders: renderReminders, restock: renderRestock, documents: renderDocuments, config: renderConfig, tutorial: renderTutorial }[tab] || renderChat);
    await Promise.resolve(renderTab());
    if (!mountIsCurrent(version, root) || previousTab === tab || runtime.activeTab !== tab) return;
    const direction = AI_TAB_ORDER.indexOf(tab) < AI_TAB_ORDER.indexOf(previousTab) ? -1 : 1;
    window.BusinessUIMotion?.enterPage?.(runtime.root.querySelector("#aiTabContent"), { kind: "peer", direction, distance: 4, duration: 160 });
  }

  function mountIsCurrent(version, root) {
    return runtime.mounted && runtime.mountVersion === version && runtime.root === root && Boolean(root?.isConnected);
  }

  function tabGuard(tab, { begin = false } = {}) {
    const root = runtime.root, version = runtime.mountVersion;
    if (begin && runtime.mounted && runtime.activeTab === tab) runtime.tabVersion += 1;
    const tabVersion = runtime.tabVersion;
    return () => mountIsCurrent(version, root) && runtime.activeTab === tab && runtime.tabVersion === tabVersion;
  }

  async function loadBaseData(version, root) {
    const client = api();
    if (!client) throw new Error("AI接口尚未加载。");
    const jobs = [client.getChatHistory({}), client.listModels({}), client.getRoutes(), client.getCatalog(), runtime.canConfigure ? client.listProviders() : Promise.resolve([])];
    const values = await Promise.all(jobs);
    if (!mountIsCurrent(version, root)) return false;
    runtime.conversations = values[0] || [];
    runtime.models = values[1] || [];
    runtime.routes = values[2] || [];
    runtime.catalog = values[3] || { providers: [], models: [] };
    runtime.providers = values[4] || [];
    renderConversationList();
    renderModelSelect();
    return true;
  }

  function renderModelSelect() {
    const select = runtime.root?.querySelector("#aiModelSelect");
    if (!select) return;
    const previous = currentView().modelId || select.value;
    const options = [];
    const grouped = new Map();
    for (const model of runtime.models) {
      const list = grouped.get(model.providerId) || [];
      list.push(model);
      grouped.set(model.providerId, list);
    }
    for (const [providerId, models] of grouped) {
      const provider = runtime.providers.find((item) => item.id === providerId);
      options.push({ value: `__provider__:${providerId}`, label: `— ${provider?.name || providerId} —`, disabled: true });
      for (const model of models) {
        options.push({ value: modelUniqueId(model), label: model.name || model.modelId, disabled: model.providerEnabled === false || ["disabled", "cooldown"].includes(model.healthStatus) });
      }
    }
    select.__setSmartOptions(options);
    const available = options.filter((option) => !option.disabled && !option.value.startsWith("__provider__:"));
    if (previous && available.some((option) => option.value === previous)) select.value = previous;
    else select.value = available[0]?.value || "";
    currentView().modelId = select.value;
    renderModelMeta();
  }

  function renderReasoningHint() {
    const hint = runtime.root?.querySelector("#aiReasoningHint");
    if (!hint) return;
    hint.textContent = ({ auto: "由模型自动决定，兼容性最好", low: "更快、更节省Token", medium: "平衡速度与分析深度", high: "更深入，耗时和Token可能增加" }[runtime.reasoningEffort] || "由模型自动决定");
  }

  function renderModelMeta() {
    const current = runtime.models.find((item) => modelUniqueId(item) === selectedModelId());
    const box = runtime.root.querySelector("#aiModelMeta");
    if (!box) return;
    box.innerHTML = "";
    if (!current) {
      box.appendChild(el("div", "ai-empty-mini", runtime.canConfigure ? "请先配置并发现模型" : "管理员尚未配置可用模型"));
      return;
    }
    const status = el("span", `ai-health-pill ${current.healthStatus || "untested"}`, modelHealthLabel(current.healthStatus));
    box.appendChild(status);
    if (current.latencyMs !== null && current.latencyMs !== undefined) box.appendChild(el("span", "ai-latency", `${current.latencyMs} ms`));
    const tags = el("div", "ai-capability-tags");
    for (const item of current.capabilities || []) tags.appendChild(el("span", "", ({ text: "文本", vision: "图片", pdf: "PDF", tools: "工具", reasoning: "推理", streaming: "流式" }[item] || item)));
    box.appendChild(tags);
  }

  function renderConversationList() {
    const box = runtime.root?.querySelector("#aiConversationList");
    if (!box) return;
    const keyword = runtime.root.querySelector("#aiConversationSearch").value.trim().toLowerCase();
    box.innerHTML = "";
    const rows = runtime.conversations.filter((row) => !keyword || row.title.toLowerCase().includes(keyword));
    if (!rows.length) return box.appendChild(el("div", "ai-empty-mini", "还没有会话，开始问一个业务问题吧。"));
    for (const row of rows) {
      const item = el("div", `ai-conversation-item${row.id === runtime.activeConversationId ? " active" : ""}`);
      const open = button("", "ai-conversation-open", () => openConversation(row.id));
      open.append(el("span", "ai-conversation-title", `${row.pinned ? "★ " : ""}${row.title}`), el("span", "ai-conversation-time", new Date(row.updatedAt).toLocaleDateString("zh-CN")));
      const tools = el("div", "ai-conversation-tools");
      tools.append(
        button(row.pinned ? "取消置顶" : "置顶", "", async () => { await api().updateChat({ conversationId: row.id, pinned: !row.pinned }); await refreshConversations(); }),
        button("删除", "danger", async () => {
          const actorKey=runtime.actorKey, root=runtime.root, mountVersion=runtime.mountVersion;
          const isCurrent=()=>mountIsCurrent(mountVersion,root)&&actorKey===runtime.actorKey;
          if (runtime.request?.view.id === row.id) return notify("请先停止这段会话的生成，再删除会话。", "warning");
          if (!(await confirmAction("确认删除这个本地AI会话？", { title: "删除AI会话", okText: "删除", cancelText: "取消", danger: true }))) return;
          if(!isCurrent())return;
          try {
            await api().deleteChat({ conversationId: row.id });
            if (!isCurrent()) return;
            runtime.views.delete(row.id);
            if (runtime.currentView?.id === row.id) {
              runtime.currentView = newView(); runtime.activeConversationId = ""; runtime.messages = [];
            }
            await refreshConversations();
            if (runtime.root && runtime.activeTab === "chat") renderChat();
          } catch (error) { if(isCurrent())notify(errorText(error), "error"); }
        })
      );
      item.append(open, tools);
      box.appendChild(item);
    }
  }

  async function refreshConversations() {
    const actorKey = runtime.actorKey;
    const rows = await api().getChatHistory({});
    if (actorKey !== runtime.actorKey) return;
    runtime.conversations = rows;
    renderConversationList();
  }

  async function openConversation(id) {
    rememberComposer();
    const view = id ? (runtime.views.get(id) || newView(id)) : newView();
    runtime.currentView = view;
    runtime.activeConversationId = view.id;
    runtime.messages = view.messages;
    view.loadVersion=(view.loadVersion || 0)+1;
    const actorKey=runtime.actorKey, version=view.loadVersion;
    const isCurrent=()=>runtime.actorKey===actorKey&&runtime.currentView===view&&view.loadVersion===version;
    await switchTab("chat", { remember: false });
    if(!isCurrent())return;
    if (id && !view.loaded) {
      try {
        const messages=await api().getChatHistory({ conversationId: id }) || [];
        if(!isCurrent())return;
        view.messages=messages;
        view.loaded = true;
      } catch (error) { if(isCurrent())notify(errorText(error), "error"); }
    }
    if (runtime.currentView !== view || !runtime.root) return;
    runtime.messages = view.messages;
    runtime.root.querySelector(".ai-workspace")?.classList.remove("sidebar-open");
    if (runtime.activeTab === "chat") renderChat();
    renderConversationList();
  }

  function messageBubble(message, index) {
    const view = currentView();
    const wrap = el("article", "ai-message " + (message.role === "user" ? "user" : "assistant"));
    if (message.pending) wrap.dataset.pending = "true";
    wrap.appendChild(el("div", "ai-message-role", message.role === "user" ? "你" : "业务助手"));
    const body = el("div", "ai-message-body");
    renderSafeMarkdown(body, message.content?.analysisText || message.content?.text || message.text || (message.pending ? "正在准备回复…" : ""));
    wrap.appendChild(body);
    if (message.role === 'assistant' && !message.pending && message.content?.validation && message.content?.contextModules?.length) {
      const validation=message.content.validation, warning=Number(validation.unverifiedCurrencyClaims || 0)>0;
      const status=el('div','ai-answer-verification'+(warning?' is-warning':''));
      status.setAttribute('role','note');
      status.append(el('strong','',warning?'有金额需要核对':'已附数据库依据'),el('span','',warning
        ? `回复中有 ${validation.unverifiedCurrencyClaims} 个金额未在汇总依据中匹配，请展开依据核对。`
        : '数据依据来自本次查询；AI 的原因分析与建议供经营判断。'));
      wrap.append(status);
    }
    if (message.content?.attachments?.length) {
      const files = el("div", "ai-message-files");
      message.content.attachments.forEach((file) => files.append(el("span", "", file.name)));
      wrap.append(files);
    }
    if (message.content?.factText) {
      const details = el("details", "ai-facts");
      details.append(el("summary", "", "查看数据库核验依据"));
      const facts = el("div", "ai-message-body");
      renderSafeMarkdown(facts, message.content.factText);
      details.append(facts);
      wrap.append(details);
    }
    if (message.content?.reasoning) {
      const reasoning = el("details", "ai-reasoning");
      reasoning.append(el("summary", "", "模型思考摘要"));
      const reasoningBody = el("div", "ai-reasoning-body");
      renderSafeMarkdown(reasoningBody, message.content.reasoning);
      reasoning.append(reasoningBody);
      wrap.append(reasoning);
    }
    if (message.content?.interrupted) wrap.append(el("div", "ai-message-status", message.content.canceled ? "已停止，已保留生成内容" : "回复中断，可重新生成"));
    if (message.providerId || message.modelId || message.content?.contextModules?.length) {
      const source = el("div", "ai-message-source");
      if (message.modelId) source.append(el("span", "", message.modelId));
      if (message.content?.contextModules?.length) source.append(el("span", "", "来源：" + message.content.contextModules.map(aiModuleLabel).join("、")));
      wrap.append(source);
    }
    if (message.role === "assistant" && !message.pending) {
      const actions = el("div", "ai-message-actions");
      actions.append(button("复制", "", async () => {
        try { await navigator.clipboard.writeText(message.content?.text || message.text || ""); notify("回复已复制。", "success"); }
        catch (_) { notify("复制失败，请选择回复文字后复制。", "warning"); }
      }));
      const previous = view.messages.find(row => row.id && row.id === message.content?.sourceUserMessageId) || view.messages.slice(0, index).reverse().find((row) => row.role === "user");
      if (previous) actions.append(button(message.content?.interrupted ? "重试" : "重新生成", "", () => {
        if (runtime.request) return notify("请先等待当前回复完成，或点击停止。", "warning");
        if (!previous.id) return notify("请等待历史记录加载后重试。", "warning");
        sendChat({sourceUserMessageId:previous.id});
      }));
      wrap.append(actions);
      if (message.content?.contextModules?.length && !message.content?.interrupted) {
        const followups=el('div','ai-followup-actions');followups.setAttribute('aria-label','继续分析');
        const modules=message.content.contextModules;
        const questions=modules.some(module=>['merchandisingStats','salesRanking'].includes(module))
          ? ['这些假发当前库存还有多少？','列出同一期间的商品销量明细']
          : modules.some(module=>['inventorySituation','inventoryWarn','restockRecommendations'].includes(module))
            ? ['这些假发本月卖了多少？','列出需补货商品及建议数量']
            : ['列出同一期间的具体明细','根据这些数据给我优先处理建议'];
        questions.forEach(question=>followups.append(button(question,'',()=>fillQuestion(question))));
        wrap.append(followups);
      }
    }
    return wrap;
  }

  function fillQuestion(question) {
    const input=runtime.root?.querySelector('#aiPromptInput');if(!input)return;
    currentView().draft=question;input.value=question;input.dispatchEvent(new Event('input',{bubbles:true}));input.focus();
  }

  function latestQueryState(view) {
    return [...view.messages].reverse().find(message=>message.role==='assistant'&&message.content?.queryState)?.content.queryState;
  }

  function analysisScopeBar(view) {
    const bar=el('div','ai-analysis-scope');bar.setAttribute('aria-label','当前分析范围');
    const previous=latestQueryState(view), filters=runtime.businessScope?.filters || Object.values(previous?.filters || {}).find(row=>row?.startDate||row?.period||row?.product||row?.size||row?.color) || {};
    const inventoryOnly=previous?.modules?.length && previous.modules.every(module=>['inventorySituation','inventoryWarn','restockRecommendations'].includes(module));
    const period=inventoryOnly ? '库存为当前查询时点' : filters.startDate ? `${filters.startDate} — ${filters.endDate || '至今'}` : filters.period || '按问题中的期间';
    const scope=el('div','ai-analysis-scope-copy');scope.append(el('strong','','分析范围'),el('span','',period));
    const product=[filters.product,filters.size ? `${filters.size} 英寸` : '',filters.color ? `色号 ${filters.color}` : ''].filter(Boolean).join(' · ');
    if(product){const label=el('span','ai-scope-product',product);label.title=product;scope.append(label);}
    bar.append(scope);
    if(runtime.businessScope || previous)bar.append(button('新分析','ai-scope-reset',()=>{runtime.businessScope=null;openConversation('');}));
    return bar;
  }

  function refreshAttachmentList() {
    const view = currentView(), host = runtime.root?.querySelector("#aiAttachmentList");
    if (!host) return;
    host.replaceChildren();
    view.attachments.forEach((file) => {
      const row = el("div", "ai-attachment");
      const preview = button("", "ai-attachment-preview", async () => {
        const actorKey=runtime.actorKey, root=runtime.root, mountVersion=runtime.mountVersion;
        const isCurrent=()=>mountIsCurrent(mountVersion,root)&&runtime.actorKey===actorKey&&runtime.currentView===view&&runtime.activeTab==='chat';
        try {
          const data = await api().previewAttachment({ id: file.id });
          if(!isCurrent())return;
          const dialog = el("dialog", "ai-attachment-dialog");
          dialog.append(el("h3", "", data.name), el("p", "", data.range || ""), el("pre", "", data.text || "发送时交给已配置的视觉线路识别。"));
          dialog.append(button("关闭", "", () => dialog.close()));
          dialog.addEventListener("close", () => dialog.remove());
          runtime.root.append(dialog);
          dialog.showModal();
        } catch (error) { if(isCurrent())notify(errorText(error), "error"); }
      });
      preview.append(el("strong", "", file.name), el("small", "", file.status === "needs-vision" ? "待视觉识别" : (file.truncated ? "已解析 · 内容截断" : "已解析")));
      row.append(preview, button("×", "ai-attachment-remove", async () => {
        view.attachments = view.attachments.filter((item) => item.id !== file.id);
        refreshAttachmentList();
        try { await api().removeAttachment({ id: file.id }); } catch (_) {}
      }));
      row.querySelector(".ai-attachment-remove").setAttribute("aria-label", "移除 " + file.name);
      host.append(row);
    });
  }

  function renderChat() {
    if (!runtime.root || runtime.activeTab !== "chat") return;
    const state = currentView();
    runtime.messages = state.messages;
    const target = runtime.root.querySelector("#aiTabContent");
    target.classList.remove("is-provider-editing");
    target.replaceChildren();
    const view = el("div", "ai-chat-view");
    view.classList.toggle('has-messages',Boolean(state.messages.length));
    view.append(analysisScopeBar(state));
    const messages = el("div", "ai-message-list");
    messages.setAttribute("aria-label", "会话消息");
    if (!state.messages.length) {
      const welcome = el("div", "ai-welcome");
      welcome.append(el("h3", "", "把假发生意，聊清楚。"), el("p", "", "看销量、查库存、了解收款与佣金。写出款式、长度或色号，就能进一步分析。"));
      const subjects=el('div','ai-analysis-subjects');subjects.setAttribute('aria-label','分析主题');
      const topics=[
        {label:'销量与款式',title:'哪些假发卖得好？',detail:'销售数量、销售金额、款式表现',question:'本月假发卖得怎么样？列出商品销量与销售金额'},
        {label:'库存与补货',title:'哪些商品该补货？',detail:'当前库存、销量依据、建议补货',question:'分析最近三个月商品销量，列出需补货商品及建议数量'},
        {label:'收款与欠款',title:'货款收回来了吗？',detail:'实收、未收、客户欠款',question:'本月收款情况与客户欠款是多少？列出需要关注的客户'},
        {label:'经营与佣金',title:'本月经营情况如何？',detail:'销售、退货、客户佣金与提成',question:'总结本月销售额、退货、客户佣金和销售代表提成'}
      ];
      topics.forEach((topic,index)=>{const item=button('','ai-analysis-topic'+(index===0?' active':''),()=>{
        [...subjects.children].forEach(node=>node.classList.remove('active'));item.classList.add('active');fillQuestion(topic.question);
      });item.append(el('span','ai-topic-label',topic.label),el('strong','',topic.title),el('small','',topic.detail));subjects.append(item);});
      welcome.append(subjects);
      const prompts = el("div", "ai-prompt-grid");
      ['本月哪些假发销量最高？','当前库存还有多少？','哪些客户欠款超过60天？'].forEach(prompt=>
        prompts.append(button(prompt,'ai-prompt-card',()=>fillQuestion(prompt))));
      welcome.append(el('p','ai-question-example','例如：本月 20 英寸 NATURE 的销量是多少？之后可以继续问“还有多少库存？”'));
      welcome.append(prompts);
      messages.append(welcome);
    } else state.messages.forEach((message, index) => messages.append(messageBubble(message, index)));
    const latest = button("回到最新回复", "ai-jump-latest", () => { state.follow = true; messages.scrollTop = messages.scrollHeight; latest.hidden = true; });
    latest.hidden = state.follow;
    messages.onscroll = () => {
      state.scrollTop = messages.scrollTop;
      state.follow = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 70;
      latest.hidden = state.follow;
    };
    const composer = el("div", "ai-composer");
    composer.innerHTML = [
      '<div id="aiAttachmentList" class="ai-attachment-list"></div>',
      '<textarea id="aiPromptInput" rows="2" maxlength="16000" aria-label="AI 问题输入" placeholder="问问销量、库存或欠款，例如：本月哪些假发卖得最好？"></textarea>',
      '<div class="ai-composer-foot"><div class="ai-composer-tools"><button type="button" id="aiAttachDocument">＋ 附件</button><div id="aiDataPolicyHost"></div></div>',
      '<div class="ai-composer-options"><div id="aiModelSelectHost"></div><div id="aiReasoningSelectHost"></div><button type="button" class="primary" id="aiSendButton">发送</button></div></div>',
      '<div class="ai-composer-caption"><span id="aiDataPolicyHint"></span><span>Enter 发送 · Shift+Enter 换行</span></div>'
    ].join("");
    const input = composer.querySelector("#aiPromptInput");
    input.value = window.__aiInitialPrompt || state.draft;
    state.draft = input.value;
    window.__aiInitialPrompt = "";
    input.oninput = () => { state.draft = input.value; updateHint(); };
    input.onkeydown = (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); if (!runtime.request) sendChat(); }
    };
    const periods=el('div','ai-period-shortcuts');periods.setAttribute('aria-label','常用分析期间');
    periods.append(el('span','','快捷提问'));
    [['本月','本月假发商品销量是多少？'],['最近30天','最近30天商品销量与销售金额是多少？'],['本年','今年假发商品销量与销售金额是多少？']].forEach(([label,prompt])=>periods.append(button(label,'',()=>fillQuestion(prompt))));
    composer.prepend(periods);
    const send = composer.querySelector("#aiSendButton");
    if (runtime.request?.view === state) {
      send.textContent = "停止";
      send.onclick = async () => {
        send.disabled = true; send.textContent = "停止中";
        try { await api().cancelChat({ requestId: runtime.request.id }); }
        catch (error) { notify(errorText(error), "error"); send.disabled = false; }
      };
    } else { send.disabled = Boolean(runtime.request); send.onclick = sendChat; }
    const attach = composer.querySelector("#aiAttachDocument");
    attach.disabled = Boolean(runtime.request?.view === state || state.parsing);
    attach.textContent = state.parsing ? "正在解析…" : "＋ 附件";
    attach.onclick = async () => {
      rememberComposer();
      state.parsing = true;
      renderChat();
      try {
        const result = await api().chooseAttachments({ attachmentIds: state.attachments.map((item) => item.id) });
        if (!result.canceled) state.attachments.push(...result.attachments);
      } catch (error) { notify(errorText(error), "error"); }
      finally { state.parsing = false; if (runtime.currentView === state) renderChat(); }
    };
    runtime.modelSelectControl = window.createSmartSelect({ options: [], value: state.modelId, placeholder: "选择模型", ariaLabel: "当前模型", className: "ai-model-select-control" });
    runtime.modelSelectControl.id = "aiModelSelect";
    runtime.modelSelectControl.onchange = () => { state.modelId = runtime.modelSelectControl.value; state.explicitModel = true; updateHint(); };
    composer.querySelector("#aiModelSelectHost").append(runtime.modelSelectControl);
    runtime.reasoningSelectControl = window.createSmartSelect({ options: [{ value: "auto", label: "自动思考" }, { value: "low", label: "低强度" }, { value: "medium", label: "中强度" }, { value: "high", label: "高强度" }],
      value: state.reasoning, ariaLabel: "思考强度", className: "ai-reasoning-select-control" });
    runtime.reasoningSelectControl.id = "aiReasoningSelect";
    runtime.reasoningSelectControl.onchange = () => { state.reasoning = runtime.reasoningSelectControl.value || "auto"; runtime.reasoningEffort = state.reasoning; localStorage.setItem("businessManagerAiReasoningEffort", state.reasoning); };
    composer.querySelector("#aiReasoningSelectHost").append(runtime.reasoningSelectControl);
    const policies = [{ value: "none", label: "业务数据关闭" }, { value: "summary", label: "业务汇总" }, { value: "masked", label: "脱敏明细" }, { value: "detail", label: "授权明细" }];
    const policy = window.createSmartSelect({ options: policies, value: state.dataPolicy, ariaLabel: "业务数据访问权限", className: "ai-data-policy-select" });
    policy.id = "aiDataPolicy";
    let permissionRequest = 0;
    const updateHint = async () => {
      const generation = ++permissionRequest;
      const hint = composer.querySelector("#aiDataPolicyHint");
      const labels = { none: "不读取业务数据", summary: "业务汇总", masked: "脱敏明细", detail: "业务明细" };
      hint.textContent = "正在核对供应商和数据权限…";
      try {
        const preview = await api().previewDataPermission({ message: state.draft, conversationId: state.id,
          modelUniqueId: state.explicitModel ? selectedModelId() : "", defaultModelUniqueId: selectedModelId(),
          requestedDataPolicy: state.dataPolicy, useBusinessContext: state.dataPolicy !== "none", businessScope: runtime.businessScope });
        if (generation !== permissionRequest || !hint.isConnected) return;
        const level = preview.canAuthorizeDetail ? "detail" : preview.effective;
        state.permissionShown = { modelUniqueId: preview.modelUniqueId, providerId: preview.providerId, level };
        hint.textContent = `本次向 ${preview.providerName} 发送${labels[level]}${preview.canAuthorizeDetail ? "（点击发送确认本次授权）" : ""}${preview.reasons.length && !preview.canAuthorizeDetail ? "；限制：" + preview.reasons.join("；") : ""}。附件按主动选择内容发送。`;
      } catch (error) {
        if (generation === permissionRequest && hint.isConnected) hint.textContent = "权限尚未确认：" + errorText(error);
      }
    };
    policy.onchange = () => { state.dataPolicy = policy.value; updateHint(); };
    composer.querySelector("#aiDataPolicyHost").append(policy);
    updateHint();
    const messagePane=el('div','ai-message-pane');messagePane.append(messages,latest);
    view.append(messagePane, composer);
    target.append(view);
    renderModelSelect();
    updateHint();
    refreshAttachmentList();
    requestAnimationFrame(() => { if (messages.isConnected) messages.scrollTop = !state.messages.length ? 0 : state.follow ? messages.scrollHeight : state.scrollTop; });
  }

  async function sendChat(options = {}) {
    if (runtime.request) return;
    rememberComposer();
    const view = currentView();
    const actorKey = runtime.actorKey;
    const original = options.sourceUserMessageId ? view.messages.find(row => row.id === options.sourceUserMessageId && row.role === "user") : null;
    const regenerating = Boolean(original);
    if (!regenerating && view.parsing) return notify("附件仍在解析，请稍候。", "warning");
    const message = regenerating ? original.content?.text || "" : view.draft.trim();
    if (!message) return;
    const modelId = selectedModelId();
    if (!modelId) return notify("请先添加供应商并选择可用模型。", "warning");
    const requestId = cryptoId();
    const displayedPermission = view.permissionShown;
    const pending = { role: "assistant", content: { text: "", reasoning: "" }, pending: true };
    const attachments = regenerating ? [] : [...view.attachments];
    if (!regenerating) { view.messages.push({ role:"user",content:{text:message,attachments} }); view.draft="";view.attachments=[]; }
    pending.content.sourceUserMessageId = original?.id;
    view.messages.push(pending); view.follow = true;
    runtime.activeRequestId = requestId;
    runtime.request = { id: requestId, view, pending, tools: [] };
    renderChat();
    try {
      const request = { requestId, conversationId: view.id, message:regenerating ? undefined : message, sourceUserMessageId:original?.id, modelUniqueId: view.explicitModel ? modelId : "",
        defaultModelUniqueId: modelId, reasoningEffort: view.reasoning, useBusinessContext: view.dataPolicy !== "none",
        requestedDataPolicy: view.dataPolicy, attachmentIds: attachments.map((item) => item.id), businessScope: regenerating ? undefined : runtime.businessScope };
      const preview = await api().previewDataPermission(request);
      if (actorKey !== runtime.actorKey || runtime.request?.id !== requestId) return;
      const level = preview.canAuthorizeDetail ? "detail" : preview.effective;
      const shown = displayedPermission;
      if (view.dataPolicy === "detail" && (!shown || shown.providerId !== preview.providerId || shown.modelUniqueId !== preview.modelUniqueId || shown.level !== level)) {
        const confirmed = await confirmAction(`本次将向 ${preview.providerName} 发送${level === "detail" ? "当前角色范围内的业务明细" : "受限级别的业务数据"}。发送目的地与先前提示不同，是否确认？`, { title: "确认本次数据授权" });
        if (!confirmed) throw new Error("已取消本次数据发送，请重新核对供应商。");
      }
      request.modelUniqueId = preview.modelUniqueId;
      const permission = await api().previewDataPermission({ ...request, confirmDetail: view.dataPolicy === "detail" });
      if (permission.providerId !== preview.providerId || permission.modelUniqueId !== preview.modelUniqueId) throw new Error("供应商已改变，请重新确认后发送。");
      if (actorKey !== runtime.actorKey || runtime.request?.id !== requestId) return;
      request.modelUniqueId = permission.modelUniqueId;
      request.grantToken = permission.grantToken;
      pending.content.permission = permission;
      const hint = runtime.root?.querySelector("#aiDataPolicyHint");
      if (hint) hint.textContent = `本次供应商：${permission.providerName}；实际数据权限：${({ none: "关闭", summary: "汇总", masked: "脱敏明细", detail: "明细" })[permission.effective]}${permission.reasons.length ? "；" + permission.reasons.join("；") : ""}`;
      const result = await api().startChat(request);
      if (actorKey !== runtime.actorKey || runtime.request?.id !== requestId) return;
      if (!regenerating) runtime.businessScope = null;
      runtime.views.delete(view.key);
      view.id = result.conversationId; view.key = result.conversationId;
      runtime.views.set(view.key, view);
      const messages = await api().getChatHistory({ conversationId: result.conversationId });
      if (actorKey !== runtime.actorKey || runtime.request?.id !== requestId) return;
      view.messages = messages;
      view.loaded = true;
      if (runtime.currentView === view) runtime.activeConversationId = view.id;
      if (runtime.root) await refreshConversations();
    } catch (error) {
      if (actorKey !== runtime.actorKey) return;
      pending.pending = false;
      pending.content.text ||= "请求失败：" + errorText(error);
      pending.content.interrupted = true;
      if (!regenerating) view.attachments = [...view.attachments, ...attachments.filter(item=>!view.attachments.some(saved=>saved.id===item.id))];
    } finally {
      if (runtime.request?.id !== requestId || actorKey !== runtime.actorKey) return;
      runtime.request = null;
      runtime.activeRequestId = "";
      clearTimeout(handleStreamEvent.timer);
      handleStreamEvent.timer = null;
      if (runtime.currentView === view) runtime.messages = view.messages;
      if (runtime.root && runtime.activeTab === "chat") renderChat();
    }
  }

  function cryptoId() {
    return globalThis.crypto?.randomUUID?.() || "ai-" + Date.now() + "-" + Math.random().toString(16).slice(2);
  }

  function handleStreamEvent(event) {
    const request = runtime.request;
    if (!event || event.requestId !== request?.id) return;
    if (event.conversationId) {
      runtime.views.delete(request.view.key);
      request.view.id = event.conversationId; request.view.key = event.conversationId;
      runtime.views.set(request.view.key, request.view);
      if (runtime.currentView === request.view) runtime.activeConversationId = event.conversationId;
    }
    if (event.type === "delta") request.pending.content.text += event.text || "";
    if (event.type === "reasoning") request.pending.content.reasoning += event.text || "";
    if (event.type === "tool") request.tools.push(event);
    if (event.type === "route-error") notify("正在尝试备用模型：" + event.message, "warning");
    if (!handleStreamEvent.timer) handleStreamEvent.timer = setTimeout(() => {
      handleStreamEvent.timer = null;
      if (!runtime.root || runtime.activeTab !== "chat" || runtime.currentView !== request.view) return;
      const container = runtime.root.querySelector('[data-pending="true"]');
      if (!container) return;
      const body = container.querySelector(".ai-message-body");
      body.replaceChildren();
      renderSafeMarkdown(body, request.pending.content.text || (request.pending.content.reasoning ? "正在分析…" : "正在查询…"));
      const messages = runtime.root.querySelector(".ai-message-list");
      if (request.view.follow) messages.scrollTop = messages.scrollHeight;
    }, 100);
  }

  async function renderReminders() {
    const isCurrent = tabGuard("reminders", { begin: true });
    if (!isCurrent()) return;
    const target = runtime.root.querySelector("#aiTabContent");
    target.innerHTML = `<div class="ai-section-head"><div><span class="ai-eyebrow">本地规则引擎</span><h3>业务提醒</h3><p>欠款与库存规则在本机计算，API不可用时仍会运行。</p></div><button type="button" class="primary" id="aiRunReminders">立即检测</button></div><details class="ai-rule-drawer"><summary>提醒规则</summary><div id="aiReminderSettings"></div></details><div class="ai-filter-toolbar"><label>类型 <select id="aiReminderType"><option value="">全部提醒</option><option value="ai-arrears-reminder">客户欠款</option><option value="ai-stock-risk">库存风险</option></select></label><label>风险 <select id="aiReminderRisk"><option value="">全部级别</option><option value="critical">严重</option><option value="high">高风险</option><option value="normal">一般</option></select></label></div><div class="ai-card-list" id="aiReminderList"><div class="ai-loading">正在读取提醒…</div></div>`;
    for (const id of ["aiReminderType", "aiReminderRisk"]) {
      const native = target.querySelector("#" + id);
      const control = window.createSmartSelect({ id, options: [...native.options].map((option) => ({ value: option.value, label: option.textContent })), value: "", ariaLabel: id === "aiReminderType" ? "提醒类型" : "风险级别" });
      control.id = id;
      native.replaceWith(control);
      control.onchange = filterReminderCards;
    }
    target.querySelector('#aiReminderType').value=runtime.reminderFilters.type;
    target.querySelector('#aiReminderRisk').value=runtime.reminderFilters.risk;
    target.querySelector('#aiReminderType').onchange=filterReminderCards;
    target.querySelector('#aiReminderRisk').onchange=filterReminderCards;
    const pager=el('div','ai-head-actions');
    pager.innerHTML='<button type="button" id="aiReminderPrev" disabled>上一页</button><span id="aiReminderPageInfo" aria-live="polite"></span><button type="button" id="aiReminderNext" disabled>下一页</button>';
    target.appendChild(pager);
    target.querySelector("#aiRunReminders").onclick = async (event) => {
      const run = event.currentTarget;
      run.disabled = true;
      try {
        const result = await api().runReminders();
        if (!isCurrent()) return;
        notify(`检测完成，新增 ${result.newCount} 条提醒。`, "success");
        runtime.reminderPage=1;await renderReminders();
      } catch (error) { if (isCurrent()) { notify(errorText(error), "error"); run.disabled = false; } }
    };
    try {
      const [reminders, settings] = await Promise.all([api().listReminders({ status: "active", page:runtime.reminderPage || 1,pageSize:100,type:runtime.reminderFilters.type,severity:runtime.reminderFilters.risk }), runtime.canConfigure ? api().getReminderSettings() : Promise.resolve(null)]);
      if (!isCurrent()) return;
      runtime.reminders = Array.isArray(reminders)?reminders:reminders?.rows || [];
      runtime.reminderPage=reminders?.page || 1;
      const pages=reminders?.pageCount || 1,total=reminders?.total ?? runtime.reminders.length;
      target.querySelector('#aiReminderPageInfo').textContent=`第 ${runtime.reminderPage} / ${pages} 页，共 ${total} 条`;
      target.querySelector('#aiReminderPrev').disabled=runtime.reminderPage<=1;
      target.querySelector('#aiReminderNext').disabled=runtime.reminderPage>=pages;
      target.querySelector('#aiReminderPrev').onclick=()=>{runtime.reminderPage--;renderReminders();};
      target.querySelector('#aiReminderNext').onclick=()=>{runtime.reminderPage++;renderReminders();};
      if (settings) {
        const settingBox = target.querySelector("#aiReminderSettings");
        settingBox.className = "ai-reminder-settings";
        const definitions = [["arrears30Island", "30天欠款上岛"], ["arrears60Island", "60天欠款上岛"], ["arrears90Island", "90天欠款上岛"], ["stockNormalIsland", "一般库存预警上岛"], ["stockHighIsland", "高风险库存上岛"], ["stockCriticalIsland", "断货/严重风险上岛"], ["backgroundDetails", "Windows后台通知显示客户/商品详情（共享电脑不建议）"]];
        definitions.forEach(([key, label]) => { const row = el("label", "ai-setting-check"); const input = document.createElement("input"); input.type = "checkbox"; input.name = key; input.checked = Boolean(settings[key]); row.append(input, el("span", "", label)); settingBox.appendChild(row); });
        settingBox.appendChild(button("保存提醒规则", "", async () => { const next = {}; definitions.forEach(([key]) => { next[key] = settingBox.querySelector(`[name="${key}"]`).checked; }); try { const result = await api().updateReminderSettings({ settings: next, baseRevision: settings.__revision }); settings.__revision = result.settings.__revision; notify("提醒规则已保存。", "success"); } catch (error) { notify(errorText(error), "error"); } }));
      }
    } catch (error) { if (isCurrent()) target.querySelector("#aiReminderList").textContent = errorText(error); return; }
    target.querySelector("#aiReminderType").onchange = filterReminderCards;
    target.querySelector("#aiReminderRisk").onchange = filterReminderCards;
    const list = target.querySelector("#aiReminderList");
    list.innerHTML = "";
    if (!runtime.reminders.length) return list.appendChild(el("div", "ai-empty-state", "当前没有活动提醒。"));
    for (const row of runtime.reminders) {
      const card = el("article", `ai-reminder-card ${row.severity}`);
      card.dataset.type = row.type; card.dataset.risk = row.severity;
      card.append(el("span", "ai-reminder-level", ({ critical: "严重", high: "高风险", normal: "一般" }[row.severity] || row.severity)), el("div", "ai-reminder-copy"));
      card.querySelector(".ai-reminder-copy").append(el("h4", "", row.title), el("p", "", row.message), el("small", "", new Date(row.lastSeenAt).toLocaleString("zh-CN")));
      list.appendChild(card);
    }
  }

  function filterReminderCards() {
    const target = runtime.root?.querySelector("#aiTabContent");
    if (!target) return;
    const type = target.querySelector("#aiReminderType")?.value || "", risk = target.querySelector("#aiReminderRisk")?.value || "";
    runtime.reminderFilters={type,risk};
    runtime.reminderPage=1;
    renderReminders();
  }

  async function renderRestock() {
    const isCurrent = tabGuard("restock", { begin: true });
    if (!isCurrent()) return;
    const target = runtime.root.querySelector("#aiTabContent");
    target.innerHTML = `<div class="ai-section-head"><div><span class="ai-eyebrow">需求预测</span><h3>补货建议</h3><p>按 M-3×20% + M-2×30% + M-1×50% 预测月销量，并覆盖2个月目标库存。</p></div><div class="ai-head-actions"><span id="aiRestockSelection"></span><button type="button" id="aiRefreshRestock">刷新</button><button type="button" id="aiExportAllRestock" disabled>导出全部建议</button><button type="button" id="aiExportRestock">导出本页选中</button><button type="button" class="primary" id="aiCreateRestockDraft">生成补货草稿</button></div></div><div class="ai-data-table"><table><thead><tr><th><input type="checkbox" id="aiRestockAll" aria-label="全选本页补货建议" checked></th><th>商品</th><th>近3月销量</th><th>预测月销量</th><th>库存</th><th>安全库存</th><th>草稿占用</th><th>建议补货</th></tr></thead><tbody id="aiRestockRows"></tbody></table></div><div class="ai-head-actions"><button type="button" id="aiRestockPrev" disabled>上一页</button><span id="aiRestockPageInfo" aria-live="polite"></span><button type="button" id="aiRestockNext" disabled>下一页</button></div>`;
    target.querySelector('#aiRefreshRestock').onclick = () => { runtime.restockPage = 1; renderRestock(); };
    target.querySelector("#aiExportRestock").disabled = true;
    target.querySelector("#aiCreateRestockDraft").disabled = true;
    try {
      const result = await api().generateRestock({ page: runtime.restockPage || 1, pageSize: 200 });
      if (!isCurrent()) return;
      runtime.restock = result.rows || [];
      runtime.restockPage = result.page || 1;
      runtime.restockTotal = result.total ?? runtime.restock.length;
      const pages = result.pageCount || 1;
      target.querySelector('#aiRestockPageInfo').textContent = `第 ${runtime.restockPage} / ${pages} 页，共 ${runtime.restockTotal} 项`;
      target.querySelector('#aiRestockPrev').disabled = runtime.restockPage <= 1;
      target.querySelector('#aiRestockNext').disabled = runtime.restockPage >= pages;
      target.querySelector('#aiRestockPrev').onclick = () => { runtime.restockPage--; renderRestock(); };
      target.querySelector('#aiRestockNext').onclick = () => { runtime.restockPage++; renderRestock(); };
      target.querySelector('#aiExportAllRestock').disabled = runtime.restockTotal === 0;
    } catch (error) {
      if (isCurrent()) {
        const cell = el("td", "ai-empty-state", errorText(error)); cell.colSpan = 8;
        const row = document.createElement("tr"); row.append(cell); target.querySelector("#aiRestockRows").append(row);
      }
      return;
    }
    const body = target.querySelector("#aiRestockRows");
    const selected = () => [...body.querySelectorAll("input:checked")].map((input) => Number(input.value));
    const updateSelection = () => { const count = selected().length; target.querySelector("#aiRestockSelection").textContent = "本页已选 " + count + " 项"; target.querySelector("#aiExportRestock").disabled = !count; target.querySelector("#aiCreateRestockDraft").disabled = !count; const all = target.querySelector("#aiRestockAll"); all.checked = count > 0 && count === runtime.restock.length; all.indeterminate = count > 0 && count < runtime.restock.length; };
    target.querySelector("#aiRestockAll").onchange = (event) => { body.querySelectorAll("input").forEach((input) => { input.checked = event.target.checked; }); updateSelection(); };
    if (!runtime.restock.length) body.appendChild(Object.assign(document.createElement("tr"), { innerHTML: `<td colspan="8" class="ai-empty-state">当前库存充足，没有补货建议。</td>` }));
    for (const row of runtime.restock) {
      const tr = document.createElement("tr");
      const cell = el("td", ""); const check = document.createElement("input"); check.type = "checkbox"; check.value = row.goodsId; check.checked = true; check.setAttribute("aria-label", "选择 " + row.name); check.onchange = updateSelection; cell.append(check); tr.append(cell);
      [
        [row.name, `${row.size || ""} ${row.color || ""}`.trim()],
        [row.months.map((item) => item.quantity).join(" / "), row.months.map((item) => item.month).join(" · ")],
        [row.forecastMonthlySales, `可信度：${({ high: "高", medium: "中", low: "低" })[row.confidence] || "-"}`], [row.currentStock, row.coverageMonths === null ? "无法估算覆盖期" : `约可售 ${row.coverageMonths} 个月`], [row.safetyStock], [row.pendingDraft], [row.recommendedQuantity, (row.limitations || []).join("；")]
      ].forEach(([main, sub], index) => { const td = el("td", index === 6 ? "ai-quantity-accent" : ""); td.appendChild(el("strong", "", main)); if (sub) td.appendChild(el("small", "", sub)); tr.appendChild(td); });
      body.appendChild(tr);
    }
    target.querySelector("#aiExportRestock").onclick = async () => { try { const result = await api().exportRestock({ goodsIds: selected() }); notify(`已导出：${result.path}`, "success"); } catch (error) { notify(errorText(error), "error"); } };
    target.querySelector('#aiExportAllRestock').onclick = async event => { const button=event.currentTarget;button.disabled=true;try { const result=await api().exportRestock({});if(isCurrent())notify(`已导出全部 ${result.rowCount} 条建议：${result.path}`,'success'); } catch(error) {if(isCurrent())notify(errorText(error),'error');}finally{if(isCurrent())button.disabled=!runtime.restockTotal;} };
    target.querySelector("#aiCreateRestockDraft").onclick = async (event) => {
      const goodsIds = selected(), create = event.currentTarget;
      if (!goodsIds.length) return;
      if (!(await confirmAction(`将 ${goodsIds.length} 条建议生成库存草稿，不会立即改变库存。是否继续？`, { title: "生成补货草稿", okText: "生成草稿", cancelText: "取消" })) || !isCurrent()) return;
      create.disabled = true;
      try { const result = await api().createRestockDraft({ goodsIds }); if (!isCurrent()) return; notify(`已生成补货草稿 ${result.orderNo || ""}`, "success"); runtime.restockPage=1;await renderRestock(); }
      catch (error) { if (isCurrent()) { notify(errorText(error), "error"); updateSelection(); } }
    };
    updateSelection();
  }

  function renderTutorial() {
    const target = runtime.root.querySelector("#aiTabContent");
    target.classList.remove("is-provider-editing");
    window.BusinessTutorial.mount(target, {
      title: "AI 使用教程", description: "从接入模型到核对业务，一步一步掌握。",
      categories: [{ id: "ai", title: "AI 助手", description: "接入、对话、权限、附件与业务工具", rows: window.BusinessTutorial.aiSections }],
      action: runtime.canConfigure ? { label: "前往模型配置", run: () => switchTab("config") } : null
    });
  }

  async function renderDocuments() {
    const isCurrent = tabGuard("documents", { begin: true });
    if (!isCurrent()) return;
    const target = runtime.root.querySelector("#aiTabContent");
    target.innerHTML = `<div class="ai-section-head"><div><span class="ai-eyebrow">清单解析</span><h3>工厂发货清单</h3><p>精确SKU优先；歧义商品必须人工确认后才能生成草稿。</p></div><button type="button" class="primary" id="aiChooseDocument">选择文件</button></div><div class="ai-document-drop" id="aiDocumentResult"><div class="ai-document-icon">⇧</div><strong>支持 Excel、CSV、TSV、TXT、图片和PDF</strong><span>图片与扫描PDF需要配置具备视觉能力的模型</span></div><div class="ai-document-history" id="aiDocumentHistory"></div>`;
    target.querySelector("#aiChooseDocument").onclick = () => previewDocument();
    try {
      const response = await api().listDocuments({page:runtime.documentPage || 1,pageSize:20});
      if (!isCurrent()) return;
      const jobs=Array.isArray(response)?response:response?.rows || [];
      runtime.documentPage=response?.page || 1;
      const pages=response?.pageCount || 1,total=response?.total ?? jobs.length;
      const history = target.querySelector("#aiDocumentHistory");
      history.appendChild(el("h4", "", `清单任务，共 ${total} 份`));
      const pager=el('div','ai-head-actions'),previous=button('上一页','',()=>{runtime.documentPage--;renderDocuments();}),next=button('下一页','',()=>{runtime.documentPage++;renderDocuments();});
      previous.id='aiDocumentPrev';next.id='aiDocumentNext';previous.disabled=runtime.documentPage<=1;next.disabled=runtime.documentPage>=pages;
      const pageInfo=el('span','',`第 ${runtime.documentPage} / ${pages} 页`);pageInfo.id='aiDocumentPageInfo';pageInfo.setAttribute('aria-live','polite');
      pager.append(previous,pageInfo,next);history.append(pager);
      for (const job of jobs) {
        const card = el("div", "ai-document-history-row");
        card.append(el("strong", "", job.fileName), el("span", "", ({ "draft-created": "已生成草稿", ready: "待生成草稿", "needs-confirmation": "待确认", "needs-vision": "需要视觉模型" }[job.status] || job.status)), el("small", "", new Date(job.updatedAt).toLocaleString("zh-CN")), button("查看 / 核对", "", () => previewDocument(job)), button("删除", "danger", async () => { try { await api().deleteDocument({ jobId: job.id }); if (isCurrent()) await renderDocuments(); } catch (error) { if (isCurrent()) notify(errorText(error), "error"); } }));
        history.appendChild(card);
      }
    } catch (error) { if (isCurrent()) notify(errorText(error), "error"); }
  }

  async function previewDocument(existingJob = null) {
    const tabIsCurrent = tabGuard("documents");
    const documentVersion=++runtime.documentVersion;
    const isCurrent=()=>tabIsCurrent() && runtime.documentVersion===documentVersion;
    if (!isCurrent()) return;
    const target = runtime.root.querySelector("#aiDocumentResult");
    if (target) target.innerHTML = `<div class="ai-loading">正在解析清单…</div>`;
    try {
      let result;
      if (existingJob) {
        let job=runtime.documentJobs.get(existingJob.id);
        if(!job) {
          if(existingJob.result)job=existingJob;
          else {const detail=await api().getDocument({jobId:existingJob.id});job=detail.job || detail;}
        }
        result={job};
      } else result=await api().previewDocument();
      if (result.job && tabIsCurrent()) {
        runtime.documentJobs.delete(result.job.id);runtime.documentJobs.set(result.job.id,result.job);
        while(runtime.documentJobs.size>4)runtime.documentJobs.delete(runtime.documentJobs.keys().next().value);
      }
      if (!isCurrent()) return;
      if (result.canceled) return renderDocuments();
      const job = result.job;
      const rows = job.result?.rows || [];
      if (!runtime.documentChoices.has(job.id)) runtime.documentChoices.set(job.id,new Map());
      const choicesDraft=runtime.documentChoices.get(job.id);
      const box = runtime.root.querySelector("#aiDocumentResult");
      box.className = "ai-document-result";
      box.innerHTML = "";
      const sheetText = job.result?.parsedSheets?.length ? `，来自 ${job.result.parsedSheets.length} 个工作表` : "";
      box.append(el("h4", "", job.fileName), el("p", "", result.duplicate ? "检测到相同文件，已打开原有解析任务，没有重复创建。" : job.result?.needsVision ? "该文件需要视觉模型识别。" : `解析 ${rows.length} 行${sheetText}，${rows.filter((row) => row.status === "matched" && !row.validationError).length} 行已精确匹配。`));
      const list = el("div", "ai-document-rows");
      for (const row of rows) {
        const item = el("div", `ai-document-row ${row.status}`);
        item.dataset.line = row.line;
        const sourceLabel = row.sheetName
          ? `${row.sheetName} · 第${row.sourceLine || row.line}行`
          : `第${row.sourceLine || row.line}行`;
        const parsedLabel = [row.sku || row.name || row.rawText || "未识别商品", row.size, row.color].filter(Boolean).join(" / ");
        item.append(el("span", "", sourceLabel), el("strong", "", parsedLabel), el("span", "", `${row.quantity || 0} 件`));
        if (row.validationError) item.appendChild(el("em", "ai-document-validation-error", row.validationError));
        if (row.status === "matched") item.appendChild(el("em", "", `已匹配：${row.match?.name}`));
        else if (row.candidates?.length) {
          const select = window.createSmartSelect({
            options: [
              { value: "", label: "请选择匹配商品" },
              ...row.candidates.map((candidate) => ({ value: String(candidate.id), label: `${candidate.name} / ${candidate.size || "-"} / ${candidate.color || "-"}` }))
            ],
            value: choicesDraft.get(Number(row.line)) || "",
            onChange: value => choicesDraft.set(Number(row.line),String(value)),
            ariaLabel: `第 ${row.line || ""} 行匹配商品`,
            className: "ai-document-goods-select"
          });
          select.addEventListener("change",()=>choicesDraft.set(Number(row.line),String(select.value)));
          item.appendChild(select);
        } else item.appendChild(el("em", "", "未找到候选商品"));
        list.appendChild(item);
      }
      box.appendChild(list);
      const showIssues = el("label", "ai-document-issues"); const issuesCheck = document.createElement("input"); issuesCheck.type = "checkbox"; issuesCheck.onchange = () => list.querySelectorAll(".ai-document-row").forEach((item) => { item.hidden = issuesCheck.checked && item.classList.contains("matched") && !item.querySelector(".ai-document-validation-error"); }); showIssues.append(issuesCheck, el("span", "", "只显示需要处理的行")); box.insertBefore(showIssues, list);
      const sourceReview = document.createElement('input'); sourceReview.type = 'checkbox';
      if (job.result?.sourceEvidence?.kind === 'vision') {
        const label = el('label', 'ai-document-issues');
        label.append(sourceReview, el('span', '', '我已逐行核对原文件，确认没有遗漏、重复或错误数量。视觉识别不能自动证明清单完整。'));
        box.appendChild(label);
      }
      if (!job.result?.needsVision && job.status !== "draft-created") box.appendChild(button("确认匹配并生成库存草稿", "primary ai-document-confirm", async () => {
        const choices = [...list.querySelectorAll(".ai-document-row .ai-document-goods-select")].map((select) => ({ line: Number(select.closest(".ai-document-row").dataset.line), goodsId: Number(select.value) })).filter((row) => row.goodsId);
        try {
          const confirmed = await api().confirmDocument({ jobId: job.id, choices, sourceFileReviewed: sourceReview.checked });
          runtime.documentChoices.delete(job.id); runtime.documentJobs.delete(job.id);
          if (!isCurrent()) return;
          notify(`已生成库存草稿 ${confirmed.draft?.orderNo || ""}，正式提交前不会改变库存。`, "success");
          renderDocuments();
        } catch (error) { if (isCurrent()) notify(errorText(error), "error"); }
      }));
    } catch (error) { if (isCurrent()) { notify(errorText(error), "error"); await renderDocuments(); } }
  }

  function providerForm(provider = {}) {
    const form = el("form", "ai-provider-form");
    const tabIsCurrent = tabGuard("config");
    const isCurrent = () => tabIsCurrent() && form.isConnected;
    const saveRequestId = globalThis.crypto?.randomUUID?.() || `provider-save-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const MANUAL_MODEL_VALUE = "__manual_model__";
    form.innerHTML = `
      <div class="ai-provider-form-heading">
        <div><strong>${provider.id ? "编辑供应商" : "添加供应商"}</strong><p>先完成常用配置即可保存；Azure与自定义请求参数位于高级设置中。</p></div>
        <span>API配置</span>
      </div>
      <div class="ai-form-grid ai-provider-core-grid">
        <label class="ai-provider-name-field">供应商名称<input name="name" required></label>
        <label class="ai-provider-template-field">供应商模板<select name="templateId"><option value="">自定义</option></select></label>
        <label class="ai-provider-protocol-field">接口协议<select name="protocol"><option value="openai-responses">OpenAI Responses</option><option value="openai-chat">OpenAI Chat兼容</option><option value="azure-openai">Azure OpenAI</option><option value="anthropic">Anthropic Messages</option><option value="gemini">Gemini GenerateContent</option><option value="ollama">Ollama</option></select></label>
        <label class="wide ai-provider-base-field"><span class="ai-field-heading"><span>Base URL</span><small class="ai-probe-status" data-base-probe-status>输入完整地址后自动测速</small></span><input name="baseUrl" required placeholder="https://api.example.com/v1"></label>
        <label class="wide ai-provider-key-field">API Key<span class="ai-secret-field"><input name="apiKey" type="password" autocomplete="off" placeholder="请输入API Key"><button type="button" class="ai-secret-toggle" aria-label="显示API Key" title="显示API Key">显示</button></span></label>
        <div class="ai-provider-model-row">
          <label class="ai-provider-model-field">默认模型<div class="ai-provider-model-controls"><span class="ai-provider-model-picker"><select name="defaultModelSelect" aria-label="默认模型"></select><input name="defaultModelManual" hidden placeholder="请输入实际API模型ID"></span><button type="button" data-provider-action="models">获取模型</button><button type="button" data-provider-action="test">测试模型</button></div><small class="ai-probe-status" data-model-probe-status>可从接口获取，或选择手动输入模型ID</small></label>
          <label class="ai-provider-enabled"><span>启用此供应商</span><input name="enabled" type="checkbox" role="switch" aria-label="启用此供应商"></label>
        </div>
      </div>
      <details class="ai-provider-advanced">
        <summary><span>高级设置</span><small>业务数据级别、Azure部署和自定义请求</small></summary>
        <div class="ai-form-grid ai-form-grid-advanced">
          <label>业务数据发送级别<select name="businessDataPolicy"><option value="summary">仅汇总（推荐）</option><option value="masked">脱敏明细</option><option value="detail">完整授权明细</option></select></label>
          <label data-azure-field>Azure部署名<input name="deployment" placeholder="仅Azure需要"></label>
          <label data-azure-field>API版本<input name="apiVersion" placeholder="如 2024-10-21"></label>
          <label class="wide">自定义请求头（JSON）<textarea name="customHeaders" rows="2" placeholder='{"X-Client":"MPcopy"}'></textarea></label>
          <label class="wide">自定义请求体（JSON）<textarea name="customBody" rows="2" placeholder='{"temperature":0.2}'></textarea></label>
        </div>
      </details>
      <div class="ai-form-actions ai-provider-form-actions"><span class="ai-save-status ai-probe-status" data-save-status></span><div class="ai-form-action-buttons"><button type="button" class="ghost ai-form-cancel">取消</button><button type="submit" class="primary">保存并检测</button></div></div>`;
    form.elements.name.value = provider.name || "";
    form.elements.apiKey.value = provider.apiKey || "";
    for (const template of runtime.catalog.providers || []) {
      const option = el("option", "", template.name);
      option.value = template.id;
      form.elements.templateId.appendChild(option);
    }
    form.elements.templateId.value = provider.templateId || "";
    form.elements.protocol.value = provider.protocol || "openai-chat";
    form.elements.baseUrl.value = provider.baseUrl || "";
    form.elements.apiKey.placeholder = provider.apiKeyConfigured ? "已安全保存，点击显示查看" : "请输入API Key";
    form.elements.deployment.value = provider.deployment || "";
    form.elements.apiVersion.value = provider.apiVersion || "";
    form.elements.businessDataPolicy.value = provider.businessDataPolicy || "summary";
    form.elements.enabled.checked = provider.enabled !== false;
    form.elements.customHeaders.value = provider.rawCustomHeaders ?? (provider.customHeaders ? JSON.stringify(provider.customHeaders, null, 2) : "");
    form.elements.customBody.value = provider.rawCustomBody ?? (provider.customBody ? JSON.stringify(provider.customBody, null, 2) : "");
    const upgradeSelect = (nativeSelect, { placeholder = "请选择", className = "" } = {}) => {
      const options = [...nativeSelect.options].map((option) => ({ value: option.value, label: option.textContent, disabled: option.disabled }));
      const control = window.createSmartSelect({ options, value: nativeSelect.value, placeholder, className: `ai-ios-select ${className}`.trim() });
      const mirror = control.querySelector(".smart-select-native-mirror");
      mirror.name = nativeSelect.name;
      mirror.setAttribute("aria-label", nativeSelect.getAttribute("aria-label") || nativeSelect.closest("label")?.firstChild?.textContent?.trim() || placeholder);
      nativeSelect.replaceWith(control);
      return control;
    };
    const templateSelect = upgradeSelect(form.elements.templateId, { placeholder: "选择供应商模板" });
    const protocolSelect = upgradeSelect(form.elements.protocol, { placeholder: "选择接口协议" });
    const businessDataPolicySelect = upgradeSelect(form.elements.businessDataPolicy, { placeholder: "选择业务数据发送级别" });
    const modelSelect = upgradeSelect(form.elements.defaultModelSelect, { placeholder: "请先获取模型", className: "ai-model-ios-select" });
    const advanced = form.querySelector(".ai-provider-advanced");
    const baseProbeStatus = form.querySelector("[data-base-probe-status]");
    const modelProbeStatus = form.querySelector("[data-model-probe-status]");
    const manualModelInput = form.elements.defaultModelManual;
    const modelsButton = form.querySelector('[data-provider-action="models"]');
    const testButton = form.querySelector('[data-provider-action="test"]');
    const keyToggle = form.querySelector(".ai-secret-toggle");
    const cancelButton = form.querySelector(".ai-form-cancel");
    const saveButton = form.querySelector('button[type="submit"]');
    const saveStatus = form.querySelector("[data-save-status]");
    let baseProbeTimer = 0;
    let baseProbeSequence = 0;
    let saveElapsedTimer = 0;
    let saving = false;
    const setProbeStatus = (node, message, tone = "idle") => {
      node.textContent = message;
      node.dataset.tone = tone;
    };
    const parseObject = (value, strict = true) => {
      if (!value.trim()) return {};
      try { return JSON.parse(value); }
      catch (error) { if (strict) throw error; return {}; }
    };
    const selectedModelId = () => modelSelect.value === MANUAL_MODEL_VALUE ? manualModelInput.value.trim() : modelSelect.value.trim();
    const syncManualModelInput = (focus = false) => {
      const manual = modelSelect.value === MANUAL_MODEL_VALUE;
      manualModelInput.hidden = !manual;
      if (manual && focus) manualModelInput.focus();
    };
    const uniqueModels = (models = []) => {
      const seen = new Set();
      return models.filter((model) => {
        const id = String(model?.modelId || "").trim();
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    };
    const renderModelChoices = (models = [], preferredModelId = "") => {
      const rows = uniqueModels(models);
      const preferred = String(preferredModelId || "").trim();
      const options = [];
      if (!rows.length && !preferred) {
        options.push({ value: "", label: "请先获取模型", disabled: true });
      }
      rows.forEach((model) => {
        options.push({ value: model.modelId, label: model.name && model.name !== model.modelId ? `${model.name} (${model.modelId})` : model.modelId });
      });
      options.push({ value: MANUAL_MODEL_VALUE, label: "手动输入模型ID…" });
      modelSelect.__setSmartOptions(options);
      if (preferred && rows.some((model) => model.modelId === preferred)) modelSelect.value = preferred;
      else if (preferred) { modelSelect.value = MANUAL_MODEL_VALUE; manualModelInput.value = preferred; }
      else if (rows.length) modelSelect.value = rows[0].modelId;
      else modelSelect.value = "";
      syncManualModelInput();
      return rows;
    };
    modelSelect.onchange = () => syncManualModelInput(true);
    renderModelChoices([], provider.defaultModel || "");
    const draftPayload = (strict = true) => ({
      id: provider.id,
      templateId: templateSelect.value,
      name: form.elements.name.value,
      protocol: protocolSelect.value,
      baseUrl: form.elements.baseUrl.value,
      defaultModel: selectedModelId(),
      apiKey: form.elements.apiKey.value,
      deployment: form.elements.deployment.value,
      apiVersion: form.elements.apiVersion.value,
      businessDataPolicy: businessDataPolicySelect.value,
      customHeaders: parseObject(form.elements.customHeaders.value, strict),
      customBody: parseObject(form.elements.customBody.value, strict),
      enabled: form.elements.enabled.checked
    });
    const setActionBusy = (buttonNode, busy, busyText) => {
      if (!buttonNode.dataset.defaultText) buttonNode.dataset.defaultText = buttonNode.textContent;
      buttonNode.disabled = busy;
      buttonNode.textContent = busy ? busyText : buttonNode.dataset.defaultText;
    };
    const runBaseProbe = async () => {
      const rawUrl = form.elements.baseUrl.value.trim();
      if (!/^https?:\/\/[^\s]+$/i.test(rawUrl)) {
        setProbeStatus(baseProbeStatus, rawUrl ? "请输入完整的 http:// 或 https:// 地址" : "输入完整地址后自动测速", rawUrl ? "warning" : "idle");
        return;
      }
      const sequence = ++baseProbeSequence;
      setProbeStatus(baseProbeStatus, "正在连接…", "checking");
      try {
        const result = await api().probeProvider({ provider: draftPayload(false), kind: "base" });
        if (sequence !== baseProbeSequence || !form.isConnected) return;
        const prefix = result.status === "healthy" ? "✓" : "!";
        setProbeStatus(baseProbeStatus, `${prefix} ${result.latencyMs}ms · ${result.message || `HTTP ${result.httpStatus}`}`, result.status === "healthy" ? "success" : "warning");
      } catch (error) {
        if (sequence !== baseProbeSequence || !form.isConnected) return;
        setProbeStatus(baseProbeStatus, `连接失败：${errorText(error)}`, "error");
      }
    };
    const scheduleBaseProbe = () => {
      window.clearTimeout(baseProbeTimer);
      baseProbeTimer = window.setTimeout(runBaseProbe, 700);
    };
    keyToggle.onclick = async () => {
      const reveal = form.elements.apiKey.type === "password";
      if (reveal && !form.elements.apiKey.value && provider.id && provider.apiKeyConfigured) {
        keyToggle.disabled = true;
        keyToggle.textContent = "读取中…";
        try {
          const result = await api().revealProviderKey({ id: provider.id });
          form.elements.apiKey.value = result.apiKey || "";
          if (!result.configured) notify("当前供应商没有已保存的API Key。", "warning");
        } catch (error) {
          notify(`读取API Key失败：${errorText(error)}`, "error");
          return;
        } finally {
          keyToggle.disabled = false;
        }
      }
      form.elements.apiKey.type = reveal ? "text" : "password";
      keyToggle.textContent = reveal ? "隐藏" : "显示";
      keyToggle.setAttribute("aria-label", `${reveal ? "隐藏" : "显示"}API Key`);
      keyToggle.title = `${reveal ? "隐藏" : "显示"}API Key`;
    };
    modelsButton.onclick = async () => {
      setActionBusy(modelsButton, true, "获取中…");
      setProbeStatus(modelProbeStatus, "正在获取模型列表…", "checking");
      try {
        const previousModelId = selectedModelId();
        const result = await api().probeProvider({ provider: draftPayload(), kind: "models" });
        const models = renderModelChoices(result.models || [], previousModelId);
        setProbeStatus(modelProbeStatus, `✓ 获取到 ${models.length} 个模型 · ${result.latencyMs}ms`, "success");
      } catch (error) {
        setProbeStatus(modelProbeStatus, `获取失败：${errorText(error)}`, "error");
      } finally { setActionBusy(modelsButton, false, "获取中…"); }
    };
    testButton.onclick = async () => {
      const modelId = selectedModelId();
      if (!modelId) return setProbeStatus(modelProbeStatus, "请先填写或获取模型ID", "warning");
      if (!(await confirmAction(`将测试 ${modelId} 的正文回复。输出额度不足时最多扩大预算重试一次，可能产生少量API费用。是否继续？`, { title: "测试模型连通性", okText: "开始测试", cancelText: "取消" }))) return;
      setActionBusy(testButton, true, "测试中…");
      setProbeStatus(modelProbeStatus, `正在测试 ${modelId}…`, "checking");
      try {
        const result = await api().probeProvider({ provider: draftPayload(), kind: "model", modelId });
        setProbeStatus(modelProbeStatus, `✓ ${result.modelId} 连通正常 · ${result.latencyMs}ms`, "success");
      } catch (error) {
        setProbeStatus(modelProbeStatus, `测试失败：${errorText(error)}`, "error");
      } finally { setActionBusy(testButton, false, "测试中…"); }
    };
    const syncProtocolFields = () => {
      const azure = protocolSelect.value === "azure-openai";
      form.querySelectorAll("[data-azure-field]").forEach((label) => { label.hidden = !azure; });
      if (azure) advanced.open = true;
    };
    advanced.open = Boolean(provider.businessDataPolicy && provider.businessDataPolicy !== "summary" || provider.deployment || provider.apiVersion || Object.keys(provider.customHeaders || {}).length || Object.keys(provider.customBody || {}).length);
    protocolSelect.onchange = () => { syncProtocolFields(); scheduleBaseProbe(); };
    form.elements.baseUrl.addEventListener("input", scheduleBaseProbe);
    form.elements.apiKey.addEventListener("input", scheduleBaseProbe);
    syncProtocolFields();
    templateSelect.onchange = () => {
      const template = (runtime.catalog.providers || []).find((item) => item.id === templateSelect.value);
      if (!template) return;
      form.elements.name.value = template.name || "";
      protocolSelect.value = template.protocol || "openai-chat";
      form.elements.baseUrl.value = template.baseUrl || "";
      renderModelChoices([], template.defaultModel || "");
      syncProtocolFields();
      scheduleBaseProbe();
    };
    if (form.elements.baseUrl.value) scheduleBaseProbe();
    const keepDraft=()=>runtime.providerDrafts.set(provider.id || "new",{...draftPayload(false),rawCustomHeaders:form.elements.customHeaders.value,rawCustomBody:form.elements.customBody.value});
    form.addEventListener("input",keepDraft);form.addEventListener("change",keepDraft);
    cancelButton.onclick = async () => {
      if (saving) return;
      runtime.providerDrafts.delete(provider.id || "new");
      window.clearTimeout(baseProbeTimer);
      window.clearInterval(saveElapsedTimer);
      await renderConfig();
      window.BusinessUIMotion?.enterPage?.(runtime.root.querySelector("#aiTabContent"), { kind: "back" });
    };
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (saving) return;
      if (!form.reportValidity()) return;
      let payload;
      try {
        payload = { ...draftPayload(), requestId: saveRequestId };
      } catch (error) {
        setProbeStatus(saveStatus, `配置格式错误：${errorText(error)}`, "error");
        return;
      }
      saving = true;
      saveButton.disabled = true;
      cancelButton.disabled = true;
      saveButton.textContent = "保存并检测中…";
      const saveStartedAt = Date.now();
      const updateSaveStatus = () => setProbeStatus(saveStatus, `正在保存配置并执行快速检测（${Math.floor((Date.now() - saveStartedAt) / 1000)}秒）`, "checking");
      updateSaveStatus();
      saveElapsedTimer = window.setInterval(updateSaveStatus, 1000);
      try {
        const result = await api().saveProvider(payload);
        runtime.providerDrafts.delete(provider.id || "new");
        if (!isCurrent()) return;
        notify(result.test?.status === "failed" ? `配置已保存，但检测失败：${result.test.message}` : "供应商已保存并完成快速检测。", result.test?.status === "failed" ? "warning" : "success");
        await renderConfig();
      } catch (error) {
        if (isCurrent()) notify(errorText(error), "error");
        if (form.isConnected) setProbeStatus(saveStatus, `保存失败：${errorText(error)}`, "error");
      } finally {
        window.clearInterval(saveElapsedTimer);
        if (form.isConnected) {
          saving = false;
          saveButton.disabled = false;
          cancelButton.disabled = false;
          saveButton.textContent = "保存并检测";
        }
      }
    };
    return form;
  }

  function openModelCapabilityEditor(card, model) {
    runtime.providerEditorVersion += 1;
    const isCurrent = tabGuard("config");
    card.querySelector(".ai-model-editor")?.remove();
    const editor = el("div", "ai-model-editor");
    editor.appendChild(el("strong", "", `人工修正：${model.name || model.modelId}`));
    const choices = el("div", "ai-model-capability-editor");
    const definitions = [["text", "文本"], ["vision", "图片"], ["pdf", "PDF"], ["tools", "工具调用"], ["reasoning", "推理"], ["streaming", "流式"]];
    definitions.forEach(([key, label]) => { const row = el("label", "ai-setting-check"); const input = document.createElement("input"); input.type = "checkbox"; input.value = key; input.checked = (model.capabilities || []).includes(key); row.append(input, el("span", "", label)); choices.appendChild(row); });
    const actions = el("div", "ai-form-actions");
    actions.append(button("取消", "", () => editor.remove()), button("保存人工修正", "primary", async () => {
      try {
        const capabilities = [...choices.querySelectorAll("input:checked")].map((input) => input.value);
        await api().updateModel({ providerId: model.providerId, modelId: model.modelId, patch: { capabilities } });
        if (!isCurrent()) return;
        notify("模型能力人工修正已保存。", "success");
        await renderConfig();
      } catch (error) { if (isCurrent()) notify(errorText(error), "error"); }
    }));
    editor.append(choices, actions);
    card.appendChild(editor);
  }

  async function renderConfig() {
    const isCurrent = tabGuard("config", { begin: true });
    if (!isCurrent()) return;
    const target = runtime.root.querySelector("#aiTabContent");
    target.classList.remove("is-provider-editing");
    target.innerHTML = `<div class="ai-section-head"><div><span class="ai-eyebrow">供应商与模型</span><h3>模型与API配置</h3><p>密钥由Windows安全存储加密，不进入SQLite、备份或日志；仅在你主动点击“显示”时临时载入当前编辑框。</p></div><div class="ai-head-actions"><button type="button" id="aiUpdateCatalog">更新签名目录</button><button type="button" class="primary" id="aiAddProvider">添加供应商</button></div></div><div class="ai-route-config" id="aiRouteConfig"></div><div class="ai-provider-list" id="aiProviderList"></div>`;
    const openProviderEditor = (provider = {}) => {
      runtime.providerEditorVersion += 1;
      target.classList.add("is-provider-editing");
      const list = target.querySelector("#aiProviderList");
      list.innerHTML = "";
      const form = providerForm({...provider,...(runtime.providerDrafts.get(provider.id || "new") || {})});
      list.appendChild(form);
      target.scrollTop = 0;
      window.BusinessUIMotion?.enterPage?.(form, { kind: "forward" });
      list.querySelector('input[name="name"]')?.focus();
    };
    const addProvider = target.querySelector("#aiAddProvider");
    addProvider.onclick = () => openProviderEditor();
    addProvider.disabled = true;
    target.querySelector("#aiUpdateCatalog").onclick = async () => { try { await api().updateCatalog(); notify("在线目录签名验证通过。", "success"); } catch (error) { notify(errorText(error), "error"); } };
    try {
      const [providers, models, routes] = await Promise.all([api().listProviders(), api().listModels({}), api().getRoutes()]);
      if (!isCurrent()) return;
      runtime.providers = providers; runtime.models = models; runtime.routes = routes;
    } catch (error) { if (isCurrent()) { notify(errorText(error), "error"); addProvider.disabled = false; } return; }
    addProvider.disabled = false;
    const routeBox = target.querySelector("#aiRouteConfig");
    routeBox.append(el("strong", "", "任务模型线路"), el("p", "", "经营数据问答自动使用“业务分析”线路；主模型尚未输出有效内容时才会切换备用模型。"));
    const routeCards = el("div", "ai-route-cards");
    const routeDefinitions = [["chat", "普通聊天"], ["business-analysis", "业务分析"], ["vision", "图片/PDF识别"], ["restock", "补货解释"]];
    const providerLabel = (providerId) => runtime.providers.find((provider) => provider.id === providerId)?.name || providerId;
    for (const [task, label] of routeDefinitions) {
      const route = runtime.routes.find((item) => item.task === task) || {};
      const card = el("section", "ai-route-card");
      card.appendChild(el("h4", "", label));
      const options = [{ value: "", label: task === "chat" ? "跟随聊天页选择" : "未单独配置" }, ...runtime.models.map((model) => ({ value: modelUniqueId(model), label: `${providerLabel(model.providerId)} · ${model.name}` }))];
      const primarySelect = window.createSmartSelect({ options, value: route.primaryModelId || "", placeholder: "选择主模型", className: "ai-ios-select ai-route-primary-select" });
      const fallbackWrap = el("div", "ai-route-fallbacks");
      runtime.models.forEach((model) => { const row = el("label", "ai-setting-check"); const input = document.createElement("input"); input.type = "checkbox"; input.value = modelUniqueId(model); input.checked = (route.fallbackModelIds || []).includes(input.value); row.append(input, el("span", "", `${providerLabel(model.providerId)} · ${model.name}`)); fallbackWrap.appendChild(row); });
      card.append(primarySelect, fallbackWrap, button("保存线路", "", async () => {
        await api().saveRoute({ task, primaryModelId: primarySelect.value, fallbackModelIds: [...fallbackWrap.querySelectorAll("input:checked")].map((input) => input.value).filter((id) => id !== primarySelect.value) });
        notify(`${label}线路已保存。`, "success");
      }));
      routeCards.appendChild(card);
    }
    routeBox.appendChild(routeCards);
    const list = target.querySelector("#aiProviderList");
    if (!runtime.providers.length) list.appendChild(el("div", "ai-empty-state", "尚未配置供应商。点击“添加供应商”开始。"));
    for (const provider of runtime.providers) {
      const card = el("article", "ai-provider-card");
      const head = el("div", "ai-provider-head");
      const copy = el("div", "");
      copy.append(el("h4", "", provider.name), el("p", "", `${provider.protocol} · ${provider.baseUrl} · 业务数据：${({ summary: "仅汇总", masked: "脱敏明细", detail: "完整授权明细" })[provider.businessDataPolicy] || "仅汇总"}`));
      const key = el("span", `ai-key-state ${provider.apiKeyConfigured ? "ok" : ""}`, provider.apiKeyConfigured ? "密钥已配置" : "无密钥");
      head.append(copy, key);
      const models = runtime.models.filter((model) => model.providerId === provider.id);
      const tags = el("div", "ai-provider-models");
      models.slice(0, 8).forEach((model) => tags.appendChild(button(`${model.name} · ${modelHealthLabel(model.healthStatus)}`, "ai-model-chip", () => openModelCapabilityEditor(card, model))));
      if (models.length > 8) tags.appendChild(el("span", "", `+${models.length - 8}`));
      const actions = el("div", "ai-provider-actions");
      actions.append(
        button("编辑", "", () => openProviderEditor(provider)),
        button("发现模型", "", async () => { const version=runtime.providerEditorVersion; try { const rows=await api().discoverModels({providerId:provider.id}); if (!isCurrent()) return; runtime.models=[...runtime.models.filter(row=>row.providerId!==provider.id),...rows]; notify(`发现 ${rows.length} 个模型。`,"success"); if (version===runtime.providerEditorVersion && !target.classList.contains("is-provider-editing")) await renderConfig(); } catch(error) { if(isCurrent()) notify(errorText(error),"error"); } }),
        button("全面检测", "", async (event) => {
          const control=event.currentTarget, version=runtime.providerEditorVersion;
          const modelId=provider.defaultModel || models[0]?.modelId || "";
          control.disabled=true;
          try {
            if (!(await confirmAction(`将检测 ${modelId || "当前默认模型"} 的正文、流式及工具能力。每项输出额度不足时最多重试一次，可能产生少量API费用。是否继续？`, {title:"全面检测模型",okText:"开始检测",cancelText:"取消"}))) return;
            control.textContent="检测中…";
            const result=await api().testProvider({providerId:provider.id,mode:"full",modelId});
            if (!isCurrent()) return;
            const detail=(result.warnings || []).map(message=>String(message).replace(/AI_[A-Z0-9_]+:\s*/g,"")).join(" ");
            notify(`${result.modelId || modelId}：${result.status==="healthy" ? "全部检测通过" : "正文回复通过，部分能力未通过"} · ${result.latencyMs} ms${detail ? "。"+detail : ""}`,result.status==="healthy" ? "success" : "warning");
            if(version===runtime.providerEditorVersion && !target.classList.contains("is-provider-editing")) await renderConfig();
          } catch(error) {
            if (!isCurrent()) return;
            notify(`${modelId || provider.name} 检测未通过：${errorText(error)}`,"error");
            if(version===runtime.providerEditorVersion && !target.classList.contains("is-provider-editing")) await renderConfig();
          } finally { control.disabled=false; control.textContent="全面检测"; }
        }),
        button("删除", "danger", async () => { if (!(await confirmAction(`确认删除供应商“${provider.name}”及其关联模型？使用该供应商的模型线路引用也会同步移除。`, { title: "删除模型供应商", okText: "删除", cancelText: "取消", danger: true }))) return; try { await api().deleteProvider({ id: provider.id }); if (isCurrent()) await renderConfig(); } catch (error) { if (isCurrent()) notify(errorText(error), "error"); } })
      );
      card.append(head, el("p","ai-provider-default",`当前检测对象：${provider.defaultModel || models[0]?.modelId || "请先选择默认模型"}。全面检测只检查此模型；点击模型标签可查看及调整各模型。`), tags, actions);
      list.appendChild(card);
    }
    const workspace = el("div", "ai-provider-workspace");
    const nav = el("nav", "ai-provider-nav");
    nav.setAttribute("aria-label", "模型供应商");
    list.before(workspace);
    workspace.append(nav, list);
    const providerCards = [...list.querySelectorAll(".ai-provider-card")];
    const selectProvider = (index) => {
      runtime.selectedProviderId=runtime.providers[index]?.id || "";
      providerCards.forEach((card, i) => { card.hidden = i !== index; });
      [...nav.children].forEach((node, i) => node.classList.toggle("active", i === index));
    };
    runtime.providers.forEach((provider, index) => {
      const item = button(provider.name, "", () => {
        if (target.classList.contains("is-provider-editing")) openProviderEditor(provider);
        else selectProvider(index);
      });
      item.append(el("small", "", provider.enabled ? "已启用" : "已停用"));
      nav.append(item);
    });
    selectProvider(Math.max(0,runtime.providers.findIndex(provider=>provider.id===runtime.selectedProviderId)));
    const routeDetails = el("details", "ai-route-disclosure");
    routeDetails.append(el("summary", "", "任务线路 · 聊天、分析、图片与补货"));
    routeBox.before(routeDetails);
    routeDetails.append(routeBox);
    renderModelSelect();
  }

  async function mount(container, options = {}) {
    const actorKey = String(options.actorKey || "");
    if (runtime.actorKey !== actorKey) {
      if (runtime.request) api()?.cancelChat?.({ requestId: runtime.request.id }).catch(() => {});
      clearTimeout(handleStreamEvent.timer); handleStreamEvent.timer = null;
      runtime.views.clear(); runtime.currentView = null; runtime.activeConversationId = "";
      runtime.documentChoices.clear();runtime.documentJobs.clear();runtime.providerDrafts.clear();runtime.documentVersion++;runtime.providerEditorVersion++;runtime.reminderFilters={type:"",risk:""};
      runtime.messages = []; runtime.conversations = []; runtime.businessScope = null;
      runtime.restock=[];runtime.reminders=[];runtime.restockPage=1;runtime.reminderPage=1;runtime.documentPage=1;runtime.restockTotal=0;
      runtime.request = null; runtime.activeRequestId = "";
    }
    runtime.actorKey = actorKey;
    const version = ++runtime.mountVersion;
    runtime.root = container;
    runtime.canConfigure = Boolean(options.canConfigure);
    runtime.canRestock = Boolean(options.canRestock);
    runtime.canDocuments = Boolean(options.canDocuments);
    if (window.__aiBusinessScope) {
      runtime.businessScope = window.__aiBusinessScope;
      window.__aiBusinessScope = null;
    }
    runtime.mounted = true;
    renderShell();
    if (!runtime.unsubscribeStream) runtime.unsubscribeStream = api()?.onStreamEvent?.(handleStreamEvent) || null;
    try {
      await loadBaseData(version, container);
    } catch (error) {
      if (mountIsCurrent(version, container)) notify(errorText(error), "error");
    }
    if (!mountIsCurrent(version, container)) return;
    const tabAllowed = runtime.activeTab === "config" ? runtime.canConfigure : runtime.activeTab === "restock" ? runtime.canRestock : runtime.activeTab === "documents" ? runtime.canDocuments : true;
    switchTab(tabAllowed ? runtime.activeTab : "chat");
  }

  function unmount(container = null) {
    if (container && runtime.root && runtime.root !== container) return;
    rememberComposer();
    window.disposeSmartControls?.(runtime.root);
    runtime.mountVersion += 1;
    runtime.mounted = false;
    runtime.root = null;
  }

  window.AICenter = { mount, unmount };
})();
function migrateBusinessManagerStorage(storage) {
  if (!storage) return;
  const namespace = "businessManager";
  const fixedSuffixes = [
    "CurrentUser",
    "Preview",
    "PrintPaper",
    "AiReasoningEffort",
    "IslandEventHistory",
    "MobileEventHistory"
  ];
  const dynamicMarkers = ["OpenTabs:"];
  const keys = Array.from({ length: storage.length }, (_value, index) => storage.key(index)).filter(Boolean);
  for (const key of keys) {
    if (key.startsWith(namespace)) continue;
    const fixedSuffix = fixedSuffixes.find((suffix) => key.endsWith(suffix));
    const dynamicMarker = dynamicMarkers.find((marker) => key.includes(marker));
    const suffix = fixedSuffix || (dynamicMarker ? key.slice(key.indexOf(dynamicMarker)) : "");
    if (!suffix) continue;
    const targetKey = `${namespace}${suffix}`;
    if (storage.getItem(targetKey) === null) storage.setItem(targetKey, storage.getItem(key));
    storage.removeItem(key);
  }
}

window.migrateBusinessManagerStorage = migrateBusinessManagerStorage;
migrateBusinessManagerStorage(window.localStorage);
migrateBusinessManagerStorage(window.sessionStorage);
