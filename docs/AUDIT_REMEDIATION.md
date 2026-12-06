# 0.1.21 全项审查修复与验收

交付版本：0.1.21。基线为 0.1.20 原工作区，保留此前未提交改动。当前状态（2026-09-11）：修复验收与发布完成。安装包从 internal 按同一 SHA-512 提升至 stable；生产云接口、迁移 0014、经营后台和官网已上线，V3 恢复协议已切换并完成真实网络复验。

SQLite 权威、动作事务和 revision 校验不变。未收款可见但不计财务，零收款可生效但不增佣金。历史费率、币种、单据快照及编号保留。升级不自动修改历史金额。

## 证据位置

- 原审查报告、问题清单及旧行为复现：`%TEMP%/business-manager-readonly-audit-6R8c9t`。
- 本轮修改前完整副本：`%TEMP%/business-manager-full-fix-baseline-V9sPEl/project`。
- 当前测试日志和页面截图：`%TEMP%/business-manager-full-fix-validation`。
- 0.1.20 安装包、blockmap、更新清单已归档至 `dist/release-archive/0.1.20`，逐文件 SHA-512 与原文件一致。
- 原已封存安全扫描未改动；下表旧证据文件均相对于原审查目录。

## 24 项确认问题

业务案例同时覆盖 SQL.js/native；原生专项明确断言不能降级 SQL.js。下表为本地修复与已运行的专项，完整候选及发布结果另列。

| 编号 | 旧行为证据 / 触发 | 修复位置 | 已通过的回归 | 兼容性与业务结论 |
|---|---|---|---|---|
| R01 | `ipc-reproductions.json`：普通数据管理员重置后接管管理员 | main `app:reset-state`；数据管理入口 | `audit-ipc-regression-test.js` | 正式重置拒绝，改为隔离演练；管理员和本机恢复凭据不变 |
| R02 | `repro-backup-commission-sqljs.json`：恢复后佣金规则、USD 追偿消失 | `src/store/business-backup.js`；main 导入预览/提交 | `R02-R10`、备份 IPC 往返 | v7 同一视图完整备份；缺佣金旧包不能覆盖已有新佣金账本，可隔离核对 |
| R03 | `repro-goods-links-native.json`：新订单使历史商品外键变空 | store 商品/客户 UPSERT | `R03`；订单创建/编辑专项 | 更新父记录不触发删除级联，原关系列保留 |
| R04 | `repro-commission-delete-sqljs.json`：删除未收款单清掉其它币种 | store 订单生命周期及分币种账户 | `R04`、`R04-paid`、佣金集成 | 专用/通用入口共享事务；重复删除不记账，同秒转换有独立事件 ID |
| R05 | `mobile-reproductions.json`：丢响应重试重复扣库存 | `mobile-submission.js`、`mobile-server.js`、`mobile/mobile.js` | `R05`、移动真实页面故障回归 | 协议 2 固定 ID、账号、内容；先查结果，删除后重试也不重建；旧页面要求刷新 |
| R06 | `repro-mobile-client-date-sqljs.json`：今天订单使用未来 8% | store 移动创建、服务器字段白名单 | `R06` | 同一次服务器时间产生编号、日期及规则，正文日期/费率不能替代 |
| R07 | `repro-return-rounding-native.json`：原佣金 200 分三次冲 300 | `commission-return.js`、`store/monthly-return.js`、store 收款/退货 | `R07-wallet/instant/afterpay/recovery`、月累计/跨期/已结算案例 | 累计差额守恒，跨月按原付款期计算；关闭账期只追加允许期间，不静默改旧账 |
| R08 | `repro-product-rate-allocation-native.json`：25,000/15,000 被均分 | `commission-allocation.js`、store 收款分摊 | `R08`、分摊专项 | 按实际佣金贡献及符合规则的行分配；整数尾差稳定，渠道和总额守恒 |
| R09 | `repro-finance-closed-opening-sqljs.json`：月结无流水账户仍改期初 | store 资金账户保存 | `R09`、资金专项 | 结账快照也锁定期初；更正走重新开账或期初调整 |
| R10 | `repro-backup-finance-links-native.json`：恢复后付款资金关联 NULL | 完整备份依赖排序、原始 ID；付款子行更新 | `R02-R10`、备份 IPC | 父记录先恢复；引用失败整包回滚，付款 ID 保持 |
| R11 | `repro-wrong-return-goods-sqljs.json`：订单行 A 搭配商品 B | `shared/mobile-order.js`、`store/history-repair.js` | `R11`、`history-return-link` | 原单派生身份，错配整笔拒绝；修复入口也核对原销售行及原单号 |
| R12 | `ipc-reproductions.json`：受限客户查询缺 SQL 参数 | store 客户临时表/范围查询 | `R12`、实际 IPC 专项 | 所有范围 SQL 绑定对应参数，普通受限查询正常 |
| R13 | `ipc-reproductions.json`：桌面伪造 mobile actor 扩大范围 | main 桌面模块白名单 | IPC 专项 | 桌面不能调用移动专用查询；内部移动使用认证身份 |
| R14 | `ipc-reproductions.json`：受限明细正确但欠款汇总全公司 | store `listMobileCustomersFromDb` | `R14` 双引擎 | 汇总取完整授权范围，与分页无关；空范围汇总为零 |
| R15 | 原报告源码链路：补货入口仅检查模块权限 | main AI 补货统一权限/会话检查；AI 页面 | IPC 生成/导出/草稿拒绝；AI、权限专项 | 需要相关模块及全公司销量；身份或权限改变后旧结果不能写回 |
| R16 | `repro-mobile-audit-identity-sqljs.json`：正文伪造审计人 | 可信移动身份派生 | `R16` | 审计只采用认证操作者 |
| R17 | `mobile-reproductions.json`：分类确认不查询 | 移动分类确认流程 | `audit-mobile-regression-test.js` | 确认立即加载，历史返回关闭面板不会跳过 |
| R18 | `mobile-reproductions.json`：重购未浏览商品误判无库存 | 移动按 ID 批量商品读取 | 移动故障回归 | 读取当前商品和库存，不依赖分页缓存 |
| R19 | `mobile-reproductions.json`：晚详情覆盖最后选择 | 详情序号、会话 epoch、AbortController | 移动故障回归 | 最后选择生效；退出、换账号、换账本清理并取消旧请求 |
| R20 | `cloud-live-cache-reproduction.json`：版本不变不再探测 | Worker dashboard、桌面 live server | `audit-cloud-regression-test.js`：真实桌面服务+D1 | 60 秒共享探测，来源变化/跨日重查；使用真实 bootstrap 扁平接口，兼容旧桌面 |
| R21 | 原测试接受超声明；新增永久领取锁复现 | `backups.js`、`backup-upload-claims.js`、迁移 0014 | 上传故障/清理/服务专项 | 写入前原子占用、索引绑定摘要；租约和唯一内容标记阻止迟到写复活；旧占用先核对 |
| R22 | `ipc-reproductions.json`：连续 8 次失败不锁定 | main 登录失败窗口 | 实际 IPC 专项 | 保持 5 次失败、锁 15 分钟；成功或窗口到期清零 |
| R23 | 原报告：CSV 仅转义引号 | `cloud/worker/src/csv.js` 与导出 | audit cloud | 数值保留语义；文本中和公式及控制/格式字符；未执行电子表格外部公式 |
| R24 | 原报告：恢复路径令牌进入日志 | V3 恢复接口、request-log、桌面恢复 | cloud service/client、audit cloud | V3 认证头；日志只记路由模板。先兼容旧包，新桌面可下载后再切默认 3 |

## 三项待验证线索

| 编号 | 结论 | 验证 |
|---|---|---|
| U01 打印本地访问 | 已补明确资源边界 | 真实 Electron 正常预览、图片字体、分页/PDF；阻止不可信脚本、frame、导航及任意文件/网络。未向实体打印机发送测试页 |
| U02 跨账号旧响应 | 已修复会话竞争 | 实际移动登录/退出/立即换账号、晚响应、购物车/提交隔离；audit mobile |
| U03 删除末页 | POST/GET 重取最后有效页 | 页数 3→2 返回第 2 页真实数据，不只改页码；audit cloud |

## 独立复核追加验证

财务复核原证据：`%TEMP%/business-manager-financial-review-012b51c322e34470b81596cb717e41d3`。独立复核在 SQL.js/native 确认了整单首笔与月累计组合、后续零新增佣金残留分摊、跨期退货少冲/返佣三处问题，已修复并加入正式案例：

- 月累计 110 万按 5%，加两次每单 10,000 奖励，合计 75,000；后续收款新增为零，退第一单后余 25,000。
- 原单 120 万，6 月收 60 万，另单收 50 万；7 月续收 60 万。全退原单按两个月冲 40,000+18,000=58,000，余 15,000。
- 6 月先退一半已冲 31,000；7 月续收后再冲 9,000，不能返还原冲销。原样保存不加流水，删除恢复累计权益。
- 覆盖多商品、钱包、已结算至钱包/线下、分期递延、关闭账期保留原分录。

上传独立故障矩阵：`%TEMP%/business-manager-r21-review-20260910-72c05e`。确认永久 claim 和多个旧对象未核算问题。正式回归补了真实处理线程终止（分块/清单写入前后）、D1 提交丢响应、清锁失败、清理与迟到写入交错、旧版多队列占用。R2 标记使用唯一内容，不能使用 ETag 相同的空标记；元数据/清单属于服务控制信息，用户配额核算加密分块数据。

独立代理后续云复核和新一轮安全边界复核被平台以 `This content was flagged for possible cybersecurity risk` 中断，不能称为完整独立安全复核通过。保留此前复现；安全相关实际 IPC、移动接口、打印和导入继续由本地回归与单独边界复查核验。没有修改原封存扫描。

## 八类维护优化

1. 订单生命周期、分摊、跨期退货、移动提交、上传领取/恢复共用服务，保持事务和局部读取。
2. 日常编号采用持久事务计数器；历史最大编号集中在迁移/导入/修复校准，编号不复用。
3. 销售代表普通资料局部更新。100,000 单测试中连续建 50 单约 1,235 ms，人员更新 33 ms，返回仅销售代表增量。
4. 数据与辅助资源路径统一，保留已安装位置；测试均使用隔离目录。
5. 运行时/静态 schema 16 的 80 张表、列与外键一致；新增提交幂等、历史修复、累计退货与分摊补正状态。
6. 历史预览绑定版本、证据和权限；确认再次校验，重复执行不重复记账，金额不随迁移自动补正。
7. 定向修复工具依赖：fast-uri 3.1.6、js-yaml 4.3.2、@xmldom/xmldom 0.8.15；相关云工具固定 undici 7.29.0、sharp 0.35.4。保持原 Electron/Wrangler 技术栈。
8. 增加实际入口回归和故障注入；保留品牌、蓝白样式、默认移动登录与角色能力。

## 验证与发布进度

已通过：核心语法、品牌审计、Dashboard 构建/类型/dry-run、Worker types/dry-run、双引擎业务专项、IPC/移动故障、schema 一致性、分摊、云服务/上传/清理、100,000 单压力。

完整候选回归日志 `test-all-candidate-0121.log`、最终 `test-all-final-0121.log` 均为 `TEST_ALL_PASS`。2026-09-11 接续时保存了 306 个源码/配置文件指纹，确认运行代码未在最终回归结束后改动。追加专项日志：`business-final-sqljs.log`、`business-final-native.log`、`upload-interruption-0121.log`、`stress-100000.log`。

真实 staging 验收的下载脚本补齐正式客户端已有的 `installId` 参数后通过；设备签名同步、重复提交、条件批量查询、AES-GCM 备份上传/重复分块/解密下载、库存导航/搜索/数量价值及 1366×768、390×844 页面均通过。生产兼容 API 上线前后及 V3 切换后均完成验收，临时账号及 R2 对象均清理。V3 下载、领取冲突、完成与重复完成，以及旧包禁止重下/续租、有效旧租约允许完成均通过。对应证据为 `staging-protocol-acceptance-0121.json`、`production-compatibility-acceptance-0121.json`、`production-acceptance-0121.json`。

生产迁移前导出已在隔离 SQLite 中恢复验证：33 张表，完整性 `ok`，外键错误 0；0014 表、字段及触发器定义核对通过。安装包核对了 78 个内嵌业务源码/数据库文件、正式云配置、默认 stable 通道、原生 SQLite、schema 16 和自动备份。NSIS 发布专项将旧的固定 schema 15 断言改为核对源数据库实测值，并补充直接从 0.1.20 槽位升级的场景。

NSIS 专项通过 9 类升级布局、2 类维护模式和 1 类启动失败回滚；测试使用 schema 16 夹具核对来源识别与文件/指针回滚，历史 schema 迁移另由完整回归中的 update-history 和佣金迁移专项覆盖。Portable 包及真实 GUI、含 portable 的数据库架构审计均通过。一处被占用的安装演练目录在清理时未能立即删除，已完整归档到验收目录的 `retained-nsis-maintenance-9556`，没有丢弃内容；工作区 `TEST_ARTIFACTS_CLEAN`。

线上复验追加修复两类网页问题：预发布官网增加精确 Route，避免生产后台通配路由覆盖其 `noindex` 和发布 API；经营后台为 HTML 提供每次响应独立的 CSP nonce，保留可信代理响应原有 CSP，并补齐站点图标与 PWA 缓存。Cloudflare 检测脚本继承 nonce，脚本策略未放开 `unsafe-inline`，Bot 防护保持启用。网站 16 个单元测试、完整页面回归及后台 80 组页面尺寸/14 种视口通过；生产资源与本地构建逐字节一致，实际登录及库存查询的控制台错误为 0。这些后续改动通过对应专项；已发布桌面业务源码未变，仍匹配最终 `test:all` 候选。

发布顺序已完成：兼容云接口与迁移先 staging，验证后 production；0.1.21 安装包先 internal 再 stable，随后网页。0.1.20 文件保留。默认 V3 及旧令牌停用在新版 stable 完整下载校验之后切换，切换时有效待作废旧令牌为 0；已有有效租约可完成但不续租。正式投入业务后不以数据库降级回滚。

| 发布项 | 最终状态 |
|---|---|
| Windows 安装包 | `BusinessManager-Setup-0.1.21.exe`，256,307,606 字节，`NotSigned` |
| internal / stable | 同一构建，完整下载 SHA-512、签名元数据、HEAD、首尾 Range 与清单均通过 |
| 生产 API Worker | `b2188ace-d44b-4c1a-b6ec-deb53721b7b5` |
| 生产经营后台 Worker | `ddef1021-df46-4dc2-ab4f-2f2dcb0547d2` |
| 生产官网 Worker | `48a24a20-e664-4df6-a863-38cd4eb40b1e`，官网显示 0.1.21 及未签名声明 |
| 留存 | `dist/release-archive/0.1.20`、`dist/release-archive/0.1.21`；最终证据 `release-completion-0121.json` |

本地安装包与正式下载一致，SHA-512 为 `vW+E0ZAAjkAEPA2yGvooE1satVTugsbS0ZPZmSI3No4/mMw7t2KSKA8LOZXzcKIidjhiOcZGcCZ+7xmTOHyr1A==`。下载入口：`https://falleaf.cc.cd/download/windows`。

真实历史金额仍由管理员在工作台逐项预览确认，不属于自动发布动作。独立安全复核的原平台中断限制见上文，不能将本次回归通过表述为完整独立安全审计通过。
