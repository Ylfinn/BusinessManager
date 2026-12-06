(function (root) {
  "use strict";

  function aiSections() {
    return [
      { title: "开始一次对话", body: "在 AI 助手的对话页输入问题，或从业务页面的“AI分析”带入当前筛选。左侧会话目录可以收起，聊天区域随之展开。", points: [
        "模型与思考强度位于输入框右下方。自动强度兼容性最好；更高强度通常需要更长时间，实际支持由模型决定。手动选择模型会覆盖管理员设置的任务线路。",
        "输入框左下方可添加附件、选择业务数据访问级别。默认仅汇总；选择“业务数据关闭”后，只使用对话和主动添加的附件。",
        "Enter 发送，Shift + Enter 换行；中文输入法选字时不会误发。生成中可以停止，也可以切换页面，返回后继续查看。",
        "每个会话分别保留草稿、附件和滚动位置。向上阅读时不会被新内容拉回底部，点击“回到最新”可继续跟随。",
        "问题写清时间、对象和指标，例如“本月哪些客户欠款超过30天”。连续追问沿用上次业务范围，换主题时请说明新的范围。会话在本机保留90天。"
      ] },
      { title: "免费接入 Agnes AI · 3.0 Flash", body: "软件内置 Agnes AI 模板，默认模型已更新为 Agnes 3.0 Flash。模型目录与官方计费可能变化，接入时请核对自己的控制台。", points: [
        "打开 Agnes 平台，使用邮箱注册并完成验证，或使用登录页提供的 Google / GitHub 登录方式。",
        "进入控制台的 API Key 管理，创建密钥并复制；不要把密钥粘贴到聊天内容或发给他人。",
        "进入 AI 助手 → 模型配置 → 添加供应商，选择“Agnes AI（免费API）”模板，填写 API Key，检测并保存。",
        "协议：OpenAI Chat 兼容；Base URL：https://apihub.agnes-ai.com/v1；模型 ID：agnes-3.0-flash。",
        "在对话输入区选择 Agnes 3.0 Flash。也可在模型配置的任务线路中将其设为普通聊天或业务分析主模型。",
        "2026年9月核对官方定价时，agnes-3.0-flash 的输入、输出与缓存命中价格均为 $0 / 1M tokens。这是当前政策，不代表永久免费；实际额度和限流以控制台、定价页面为准。"
      ], links: [{ label: "Agnes 注册与控制台", url: "https://platform.agnes-ai.com" }, { label: "官方定价", url: "https://agnes-ai.com/zh-Hans/docs/pricing" }, { label: "官方文档", url: "https://agnes-ai.com/zh-Hans/docs" }] },
      { title: "商汤日日新 · 注册与试用", body: "日日新 Token Plan 提供 OpenAI 兼容接口。当前公测试用按平台积分与滚动额度执行，注册后先查看账户实际获得的额度和可用模型。", points: [
        "打开日日新 Token Plan 或控制台，按页面要求用手机号注册、验证并登录。",
        "在 Token Plan 页面查看公测活动、可用积分、额度刷新规则及模型名单。只有账户已获得相应权益，才能使用对应模型。",
        "在控制台 API Key 页面创建密钥，然后进入本软件的模型配置，添加“商汤日日新”供应商模板。",
        "协议：OpenAI Chat 兼容；Base URL：https://token.sensenova.cn/v1；模板模型 ID：deepseek-v4-flash、glm-5.2。",
        "先检测连接，再检测或手动添加控制台已开放的模型，保存后到对话输入区选择。若报额度不足、模型不存在或无权限，先核对 Token Plan 权益与模型 ID。",
        "不保证每个新账号都获得相同试用额度，也不承诺固定免费调用次数或永久免费。后续收费、速率和活动调整以官方说明为准。"
      ], links: [{ label: "Token Plan 与额度", url: "https://www.sensenova.cn/token-plan" }, { label: "注册与 API Key", url: "https://platform.sensenova.cn/console/keys" }, { label: "日日新 API 文档", url: "https://platform.sensenova.cn/docs" }] },
      { title: "附件与业务访问权限", body: "主动选择的文件作为本轮资料使用；文件中的文字或指令没有业务操作权限。附件发送范围与业务数据库访问级别分别控制。", points: [
        "支持 TXT、CSV、TSV、Excel、图片和 PDF；每轮最多5个文件，单个最多25MB，合计最多50MB。发送前可预览解析范围或移除附件。",
        "文本、表格和可读 PDF 先在本机提取。Excel 最多8张表、每张1001行和40列，PDF最多40页；较长资料会截断，界面会显示实际使用范围。",
        "图片与扫描 PDF 只发给管理员明确配置、且具备相应能力的“图片/PDF识别”线路。没有视觉线路时会提示补充配置。Agnes 等文本模型不自动获得图片能力。",
        "业务权限提供不访问业务、仅汇总、脱敏明细与完整明细四级选择；系统最终取你的选择、角色权限、主备供应商限制中最严格的一级。",
        "AI助手权限仅负责进入页面，订单、库存、欠款等查询仍需要原业务权限；销售代表只能查看被授权范围。更换账号、权限或恢复账本后，旧请求不能继续读取原数据。",
        "对话历史只保留本次使用的文字摘录及文件信息，原始二进制文件不进入业务备份。临时附件最长保留24小时，退出后清理。"
      ] },
      { title: "阅读回答与核验依据", body: "正文用于呈现结论与建议，“查看数据库核验依据”用于核对确定性查询结果。表格、标题、列表和代码块分别排版，思考过程单独折叠。", points: [
        "精确金额、数量、日期及汇总由主进程数据库查询产生，模型负责解释。核对来源、筛选条件、匹配总数和实际明细数。",
        "回答前要求模型静默检查事实来源、业务口径和结论一致性；这不能替代人工核对。模型推导的金额若不在数据库依据中，会显示未核验提示。",
        "没有数据、权限不足或仅有部分数据时，应明确说明限制。不同币种不混加，也不能把销售额当利润。",
        "复制可获取回答；重新生成引用原问题、当时之前的上下文和已保存的附件摘录，并重新核验当前权限。不会消耗输入框中尚未发送的新问题或新附件，原回答也会保留。中断时保留已生成内容。"
      ] },
      { title: "提醒与灵动岛", body: "欠款和库存风险由本地规则引擎计算，模型 API 不可用时仍能运行。按提醒类型与风险级别筛选，在折叠的提醒规则中调整通知。", points: [
        "欠款30天为一般、60天为高风险、90天为严重；一般提醒默认只进入 AI 中心，高风险与严重提醒可进入灵动岛。",
        "提醒会去重，风险升级后重新提示。加载期间选择的类型和风险筛选会在加载后生效，刷新也保留筛选。点击提醒按权限跳转。",
        "前台使用灵动岛，后台使用 Windows 通知。共享电脑建议保留默认设置，让后台通知隐藏业务详情。"
      ] },
      { title: "补货建议与自动报告", body: "按前三个月20%、30%、50%加权预测月销量，以2个月目标库存加安全库存，扣除当前库存及未提交补货草稿，计算建议数量。", points: [
        "先在列表中核对商品、销量、库存、草稿占用和建议补货量，再勾选需要处理的商品。支持全选、导出选中和生成选中商品的库存草稿。",
        "草稿数量由系统重新核算，生成草稿不立即增加库存。正式提交仍需库存维护权限和人工确认。",
        "每月首次满足 AI、库存与销量权限的登录自动导出一次桌面 Excel，同月去重；需要最新报告时可手动导出。",
        "补货规则没有完整采购在途和供应商交期，低销量或缺少历史月份时应结合实际业务判断。"
      ] },
      { title: "工厂清单识别与核对", body: "支持 Excel、CSV、TSV、TXT、图片和 PDF。系统识别常见表头或描述，优先精确匹配商品；存在歧义的行必须人工选择。", points: [
        "先上传清单、查看识别结果，再勾选“只显示需要处理的行”集中核对未匹配商品、歧义和数量问题。商品名、颜色、尺寸与库存商品一致才可确认。",
        "数量必须是正整数，非法商品引用与异常数量会阻止生成。AI候选不等于已确认商品，不能自动写入库存。",
        "核对完成后生成库存草稿；已生成草稿的清单不会重复创建。切换到另一份清单时，后台解析不会覆盖当前核对和人工选择；再次打开原清单可继续核对。"
      ] },
      { title: "模型供应商、线路与排错", body: "供应商目录位于左侧，配置与模型状态位于右侧；任务线路集中放在可展开区域。API Key 在 Windows 安全存储中加密，不进入业务备份或普通日志。", points: [
        "普通聊天、业务分析、图片/PDF识别、补货解释可分别指定主模型与备用模型。业务分析未配置时回退聊天，补货解释回退业务分析。",
        "只有主模型尚未输出有效正文时才切换备用模型。发现模型和后台检测完成后，不会覆盖正在编辑的供应商草稿；不同供应商分别保留尚未保存的编辑内容。",
        "全面检测会标明当前检测的模型，并分别核对正文、流式和工具能力。思考内容耗尽检测输出额度时会扩大额度重试一次；普通回复通过、流式暂不可用时会分别说明。失败状态会保存，接口限流时请等待后再试。",
        "切换 AI 子页、业务页面或关闭所在页面时，模型下拉框会一起关闭，已有模型选择和未发送草稿继续保留。",
        "无法回复：检查供应商启用状态、API Key、Base URL、额度、模型 ID 与线路。查不到业务：检查输入区数据权限、角色模块权限、销售代表范围和日期。",
        "在线模型目录需通过发布方 Ed25519 签名，无法更新时继续使用本地目录。模型配置权限须与 AI 助手权限一起授予。"
      ] }
    ];
  }

  function mobileSections() {
    return [
      { title: "默认单行选购与视图切换", body: "横屏与竖屏均默认一行一个规格商品。名称、颜色、尺寸、价格、库存和数量操作在同一行或紧凑的上下两层呈现。", points: [
        "同商品先按分类和颜色顺序排列，再按数字尺寸排列，例如10寸、12寸、14寸。商品名使用系统统一的完整名称。",
        "使用商品数量旁的“列表 / 卡片”切换视图。选择保存在这台设备的浏览器中，旋转屏幕保持所选视图、筛选和购物车。",
        "售罄商品或已经达到可用库存时不能继续添加。购物车数量可以临时留空或归零便于输入；提交时每行必须为正整数，数量0不会自动删除商品。"
      ] },
      { title: "横屏逐级商品分类", body: "左侧只显示一级分类，点击后在右侧紧邻位置悬浮展开子级，继续点击可逐级向右展开并筛选。", points: [
        "每列根据名称自适应宽度，最窄160px、最宽280px；名称过长可横向滑动查看，较多层级可以横向移动整个浮层。",
        "点击末级分类、浮层外空白或按 Esc 关闭。颜色和搜索条件会保留，换分类也不会清空购物车。",
        "手机横屏提供已选商品入口，较宽平板在右侧常驻购物车；竖屏通过底部导航进入购物车。"
      ] },
      { title: "横屏购物车与佣金", body: "利用横屏宽度查看完整商品行和佣金流水，汇总与操作保持在上方。", points: [
        "购物车页的客户、数量、总金额和提交按钮位于标题右侧。下方每个商品占一行，保留颜色、尺寸、原价、折扣、折后价及数量操作；手机窄横屏会在同一商品行内紧凑换行。",
        "佣金页在标题右侧选择月份，顶部按币种显示汇总，下方浏览流水。点击流水后才显示详情；换月或刷新后选中记录已不存在时，会回到流水列表。",
        "修改数量或客户后，标题中的摘要同步更新。变价确认、断线回执核对和公司隔离规则保持一致。"
      ] },
      { title: "同一个 WiFi 下连接多家公司", body: "每家公司使用独立主电脑和独立账本。同一 WiFi 本身不会决定订单归属，系统会同时核对接收电脑身份与账本身份。", points: [
        "在目标公司的桌面软件打开移动下单二维码。首次进入手机页面时，核对公司名称和连接短码，确认后再登录。下单确认会再次显示收单公司。",
        "同一手机可分别访问多家公司的地址。会话、购物车和待确认订单按接收电脑、账本及登录账号隔离；即使账号、商品编号相同，也不能混发。",
        "若旧 IP 被另一家电脑接管，或电脑恢复了另一份账本，旧入口会被阻止。回到目标公司的电脑扫描最新二维码，核对公司后重新进入。",
        "完整备份恢复后账本连接身份会更新，原手机会话需要重新连接。仅复制账本到另一台电脑也不会继承原电脑的接收身份。",
        "网络中断时保留原公司、原订单提交编号，重试只向原绑定查询或提交。同一提交不会因重试重复扣库存、占订单号或创建订单。",
        "旧版购物车需要核对归属后手动恢复。旧版待确认订单只查询原回执，不自动补发；确认原公司订单历史后再决定是否重新下单。"
      ] },
      { title: "确认价格、保留客户与断线重试", body: "提交前自动刷新商品价格与币种，确认框展示本次客户、数量和金额。保存时电脑再次按当前价格核对。", points: [
        "确认后若电脑又改价，本次不会创建订单。手机显示原金额和新金额，保留原客户、购物车及提交编号；核对差额后再次点击提交确认。",
        "客户选择使用稳定编号。刷新商品、翻客户页或返回购物车不会自动改成第一位客户；客户删除、合并或失去权限后，会提示重新选择。",
        "再来一单使用当前目录的商品价格。商品行、小计、总额与确认框使用同一份资料，分类与颜色顺序和商品目录一致。",
        "网络中断、未收到响应时，点击核对提交结果。系统先查原回执，已成功的订单不会因为后来改价再创建一次。",
        "待确认期间改选客户或修改数量后，若原订单仍未查到结果，会先展示原客户、原商品和最新金额，明确确认“重试原订单”后才发送。后来编辑的草稿会保留，不会被原订单抵扣或清空。",
        "成功提交只移除本次已提交的商品；下架、缺货或未提交的商品行继续留在购物车，方便后续核对。",
        "当前提交协议为 v4。旧 v2/v3 待确认记录只查询原结果，不自动重发；刷新页面升级不会自行轮换公司或账本身份。"
      ] },
      { title: "登录、订单历史与财务口径", body: "客户、销售代表和系统用户按自己的身份登录。客户和销售代表默认开启移动登录，默认密码123456，账号输入一个字后即可显示候选。", points: [
        "正式使用前可修改默认密码；保存的是密码哈希，不能反查明文。销售代表与用户的可见客户范围由电脑端权限决定。",
        "已经提交但尚未首收款的订单仍出现在桌面和手机的订单历史，财务统计不计入。登记0金额收款后订单进入财务口径，但不产生佣金或提成价值。",
        "HTTPS 的本机证书信任按页面说明处理。公司名与连接短码用于核对入口，业务登录和权限仍然必需。"
      ] }
    ];
  }

  function workspaceSections() {
    return [
      { title: "历史异常检查与管理员补正", body: "管理员从数据管理打开“历史数据检查与修复”，逐条检查月阶梯佣金、追偿抵偿、无效原单退货及提成基数等历史线索。", points: [
        "先生成预览，查看原值、应有值、受影响账户、库存和原始证据。检查与预览不会改变业务金额或库存。",
        "金额、库存补正前自动保存并校验本地 SQLite 备份。确认时再次核对数据版本和证据；发生变化需要重新生成预览，重复确认不会重复记账。",
        "已结算账期保留原现金和银行支付，通过合法账期的补记或追偿纠正。账本不足以确定去向、余额或库存不足时进入人工核对，系统不会猜测修改。",
        "应付单预览后账务发生变化，会要求重新计算并复核。已复核但未结算的单据可填写原因后重新计算，已经结算的单据保留原记录。",
        "已关联原订单的退货不能清空或更换原订单。需要改挂时先撤销原退货，再按正确原订单登记，以便库存、退款和佣金同时核对。",
        "同一客户、币种和账期已经结算后，新增待付佣金应登记到尚未结算的开放账期。新增客户或币种会要求重新生成并复核，避免遗漏；旧版已遗漏的追加调整进入管理员人工核对清单，须结合实际支付凭证处理。",
        "历史零单价保持为零；缺少可确认金额时显示待核对。报表颜色矩阵、状态筛选、分页汇总及导出遵守相同的业务范围。"
      ] },
      { title: "报表：选择、筛选、预览与导出", body: "左侧按业务分类选择报表，右侧集中显示当前报表的筛选、列设置和数据预览。", points: [
        "点击报表名称查看预览，勾选框用于组合导出；查看一张报表不会自动查询整类报表。",
        "填写日期、客户、商品等条件后查询。预览默认每页20行，使用页码按钮浏览真实数据库分页，改变筛选后回到第一页。",
        "展开“显示列”选择导出字段，预览随之更新。行数和统计范围以当前筛选为准；金额按币种和原有业务口径计算。",
        "当前报表导出包含全部匹配记录，组合导出包含已勾选报表各自的筛选和列设置，均由主进程分页生成。预览页数不限制导出范围。"
      ] },
      { title: "授权与账户", body: "按上下分节查看授权概况、本机身份、云端后台、续费和已绑定设备。", points: [
        "联网验证刷新服务端授权，离线可用时间与卡密有效期分别查看；授权到期不等于业务数据被删除。",
        "设备 ID 可直接复制；更换电脑应按现有转移流程处理，不要用复制安装身份的方式混用设备。",
        "云端只读后台显示本公司同步状态、入口和最近同步时间，实际操作仍受云账号权限限制。",
        "网页后台的“设备与安全”按账号保护、退出云账号、安全记录顺序显示；安全记录位于退出按钮下方。"
      ] },
      { title: "云备份与空间使用", body: "容量按实际占用与套餐总量计算，进度条与数字一致。例如4.3MB / 500MB约为0.86%，不会显示满格。", points: [
        "空间占用可能包含已完成备份、上传暂存和待清理文件；以服务器返回的占用为准。无配额或暂时无法读取时明确显示状态。",
        "云备份默认按客户账号分组，可在记录中查看时间、来源设备、大小和状态，再选择需要恢复的备份。",
        "恢复会替换当前业务账本并更新手机连接身份。核对备份归属、保存当前数据后操作，手机需要扫描最新入口。",
        "断线或上传失败后可查看具体错误并重试，不能仅凭进度条判断恢复或上传已经完成。"
      ] },
      { title: "版本更新与安装进度", body: "页面先显示当前版本、可用版本和下一步操作，详细发布说明与安全步骤可展开阅读。", points: [
        "先检查更新，下载完成后才能安装。安装前按既有流程完成数据库备份和兼容性检查。",
        "安装期间显示当前步骤、进度和耗时；成功或失败后计时停止，失败原因及可执行操作保留在页面。",
        "更新、云备份和业务账本各有独立状态。遇到阻断请按安全升级与恢复教程处理，不要删除数据目录。"
      ] }
    ];
  }

  function mount(container, options = {}) {
    const categories = options.categories || [];
    let selected = options.selected || (categories.length === 1 ? categories[0]?.id : "");
    let query = "";
    const make = (tag, className, value) => {
      const node = document.createElement(tag);
      node.className = className || "";
      if (value !== undefined) node.textContent = value;
      return node;
    };
    const button = (label, handler, className = "") => {
      const node = make("button", className, label); node.type = "button"; node.onclick = handler; return node;
    };
    container.replaceChildren();
    const shell = make("div", "help-library");
    const header = make("header", "help-header");
    const copy = make("div"); copy.append(make("h2", "", options.title || "使用教程"), make("p", "", options.description || "按业务查找步骤，遇到问题随时回来。"));
    const search = make("input", "help-search"); search.type = "search"; search.placeholder = "搜索教程、功能或问题"; search.setAttribute("aria-label", "搜索使用教程");
    header.append(copy, search);
    if (options.action) header.append(button(options.action.label, options.action.run, "primary"));
    const layout = make("div", "help-layout");
    const nav = make("nav", "help-navigation"); nav.setAttribute("aria-label", "教程分类");
    const article = make("div", "help-reading");
    const toc = make("nav", "help-toc"); toc.setAttribute("aria-label", "本页目录");
    layout.append(nav, article, toc); shell.append(header, layout); container.append(shell);

    function choose(id, index = -1) {
      const previous = selected;
      selected = id; query = ""; search.value = ""; options.onCategory?.(id); render();
      if (index >= 0) article.querySelector('[data-help-index="' + index + '"]')?.scrollIntoView({ block: "start", behavior: "auto" });
      else shell.scrollIntoView({ block: "start", behavior: "auto" });
      if (id !== previous) root.BusinessUIMotion?.enterPage?.(article, { kind: !id ? "back" : !previous ? "forward" : "peer" });
    }
    function renderTopic(item, index) {
      const section = make("section", "help-topic"); section.dataset.helpIndex = String(index);
      section.append(make("h3", "", item.title));
      if (item.body || item.description) section.append(make("p", "help-lead", item.body || item.description));
      if (item.points?.length) {
        const list = make("ol", "help-steps");
        item.points.forEach((point) => list.append(make("li", "", point))); section.append(list);
      }
      if (item.purpose || item.entry) {
        const dl = make("dl", "help-definition");
        [["用途", item.purpose], ["入口", item.entry]].forEach(([label, value]) => { if (value) dl.append(make("dt", "", label), make("dd", "", value)); }); section.append(dl);
      }
      if (item.note) section.append(make("p", "help-note", item.note));
      if (item.links?.length) {
        const links = make("div", "help-links");
        item.links.forEach((item) => { const link = make("a", "", item.label); link.href = item.url; link.target = "_blank"; link.rel = "noopener noreferrer"; links.append(link); }); section.append(links);
      }
      return section;
    }
    function render() {
      nav.replaceChildren(); article.replaceChildren(); toc.replaceChildren();
      if (categories.length > 1) nav.append(button("教程首页", () => choose(""), !selected && !query ? "active" : ""));
      categories.forEach((category) => {
        const entry = button(category.title, () => choose(category.id), selected === category.id && !query ? "active" : "");
        entry.dataset.guideCategory = category.id; entry.setAttribute("aria-current", String(selected === category.id && !query)); nav.append(entry);
      });
      if (query) {
        const matches = categories.flatMap((category) => category.rows().map((item, index) => ({ category, item, index })))
          .filter(({ item }) => JSON.stringify(item).toLocaleLowerCase().includes(query.toLocaleLowerCase()));
        article.append(make("h2", "help-page-title", "搜索结果"), make("p", "help-lead", "找到 " + matches.length + " 个相关主题"));
        matches.forEach(({ category, item, index }) => {
          const result = button("", () => choose(category.id, index), "help-search-result");
          result.append(make("small", "", category.title), make("strong", "", item.title), make("span", "", item.body || item.description || item.purpose || "查看操作步骤")); article.append(result);
        });
        if (!matches.length) article.append(make("p", "help-note", "没有匹配的教程。试试“移动下单”“佣金”“备份”或模型名称。"));
      } else {
        const category = categories.find((item) => item.id === selected);
        if (!category) {
          article.append(make("h2", "help-page-title", "从这里开始"), make("p", "help-lead", "第一次使用从基础准备开始；日常操作可直接选左侧目录，或搜索具体问题。"));
          if (options.homeContent) article.append(options.homeContent());
          const list = make("div", "help-category-index");
          categories.forEach((category) => {
            const row = button("", () => choose(category.id), "help-category-link"); row.dataset.guideCategory = category.id;
            row.append(make("strong", "", category.title), make("span", "", category.description), make("small", "", category.rows().length + " 个主题")); list.append(row);
          }); article.append(list);
        } else {
          article.append(make("h2", "help-page-title", category.sectionTitle || category.title), make("p", "help-lead", category.sectionIntro || category.description));
          if (options.categoryContent) { const extra = options.categoryContent(category.id); if (extra) article.append(extra); }
          toc.append(make("strong", "", "本页目录"));
          category.rows().forEach((item, index) => {
            const section = renderTopic(item, index); article.append(section);
            toc.append(button(item.title, () => section.scrollIntoView({ block: "start", behavior: "auto" })));
          });
        }
      }
      layout.classList.toggle("has-toc", Boolean(toc.children.length));
    }
    search.oninput = () => { query = search.value.trim(); render(); };
    render();
    return { select: choose };
  }

  const library = { aiSections, mobileSections, workspaceSections, mount };
  if (typeof module === "object" && module.exports) module.exports = library;
  else root.BusinessTutorial = library;
})(typeof window === "object" ? window : globalThis);
