# 修复与验证记录

本页保留 2026-10-03 及此前的审查记录；当前金额 V2、客户资金与修复验收状态见 [AUD26 验收记录](AUDIT26_VALIDATION.md)。以下“暂停”“未完成”仅为历史状态。

## 当前交付阶段（2026-10-03）

最新任务为奈拉业务14项审查问题修复，已按约定范围完成，详见`NGN_FIXES.md`和`ngn-closure.json`。152阶段从头整轮已得到`TEST_ALL_PASS`，日志`business-manager-ngn-complete-3812577a331b4635bb0c091a1e510346.log`；受检源码哈希保持不变。最终10万单压力测试也通过，13个依赖目录审计均为0告警。未发布安装包或部署生产。

下方内容保留此前排查过程。金额V2、多币种小数升级按用户要求暂停，不能将本轮奈拉修复或schema17/备份8误读为金额格式2已启用。

本轮授权范围：实现修复、隔离迁移及测试；不修改正式账本、不打包、不部署。当前桌面版本号仍为 0.1.24，不代表本轮源码已发布。

## 续作：退货币种账户已接入（2026-10-02）

本次继续结果：桌面完整回归已得到`FULL_TEST_PASS`。补修旧快照缺失/陈旧客户ID时的读取：订单列表、详情和动作读取以非空关系表客户ID为准，完整备份原始快照仍保持不变；同名客户专项目录`business-manager-return-edge-MtRXNb`（sql.js）/`business-manager-return-edge-bfaBTz`（native）。初次专项因误用列表模块名/漏传移动角色失败，修正为实际桌面待收款/已收款查询后通过，未放宽产品过滤。

金额格式检查已接到数据库打开、隔离查询、旧数据读取、恢复及JSON回退边界；未适配的格式2账本会明确拒绝，未启用最小单位格式。两引擎证据`business-manager-money-runtime-gwAKND`/`business-manager-money-runtime-PBS4TT`。专项最初因sql.js构造器复用Buffer导致测试基线被改变，改为独立Uint8Array副本；不是产品金额异常。包含这两个专项的新整轮为146阶段，日志`business-manager-return-runtime-all-defb7740aea24c3db7fead160ce139db.log`，须以最终退出结果为准。

用户原备份再次native隔离恢复通过：`business-manager-backup-compatibility-OWyFke`，17单/1付款/16待收款/3规则版本保持，原始SHA256未变。

格式边界独立复审继续发现并修复：损坏元数据列触发JSON回退、元数据视图被当成缺表、NULL标记回退1、重复标记歧义、内部`loadState(true)`在校验前覆盖未知格式。新增双引擎覆盖拒绝及格式1正常重置，证据`business-manager-money-runtime-1HbqWY`/`business-manager-money-runtime-Hb5x2m`；旧失败复审证据`money-format-adversarial-EIXj65`/`money-format-force-Xk4wWQ`。完整备份可注入额外格式元数据的反例`business-manager-money-runtime-8Sh9G8`也已修复；所有容器检查显式金额版本，主进程检查外层最低读取能力，格式8预览不再显示7。真实`audit-ipc-regression-test.js`已通过；原用户备份最新证据`business-manager-backup-compatibility-vBhgKZ`仍保持原样。

146阶段整轮停止在update-history：空数据源已输出正确报告，却以Windows原生异常`0xC0000005`退出；独立12次复现2次，属于退出时序/运行时问题，非备份内容或预期退出码写错。失败证据`business-manager-probe-repeat-A7gA29`。更新探测完成后改为在下一轮事件循环退出，避免在app-ready微任务中直接销毁原生运行时；12次复测全通过（`business-manager-probe-repeat-VMBKsN`），历史升级矩阵增加24次早退出且全部通过。未放宽退出码校验。该修复后仍需新的整轮TEST_ALL_PASS；不得把之前的中途日志称为最终146阶段通过。

上述代码全部修改后的`test:smoke`、`test:full`、`test:mobile`分别得到`SMOKE_TEST_PASS`、`FULL_TEST_PASS`、`MOBILE_REGRESSION_PASS`；schema一致性为82表，语法和品牌检查通过。金额格式拒绝边界独立复审无剩余可复现问题。Money V2仍未接通全业务最小单位存储、十进制字符串接口及完整迁移，整套方案仍不能关闭。

前述“跨币种退货余额仍混用”是上一检查点状态。本次已增加SQLite权威的`customer_return_account`（客户＋币种）和初始化/核对状态表，接通收款、退货、删除/恢复、历史补正、账户流水及备份恢复。

- NGN/USD余额独立；同名历史客户按原单客户ID扣款。跨币种/跨客户抵扣被拒绝且事务无部分写入。
- 流水按币种查询，包含删除负记录与恢复正记录，末条余额与分账户一致；实际界面增加币种选择。
- 无法确定的历史期初余额不猜测币种。在现有历史修复工作台选择币种、预览、确认；确认前备份，事务再次检查版本/证据，重复确认不重复入账。
- 历史身份问题消除后，工作台允许凭当前一致证据确认账户就绪；不是永久卡在review。
- 旧数据整体替换会同时清理并重新识别退货账户，避免新旧账本余额残留。历史补正同时更新分账户和当前公司币种镜像。
- 补修佣金账户：切换公司币种不复制已有余额；无佣金规则旧单使用历史佣金余额时，仍按原单币种登记余额台账。原有已经发生的异常不会被自动改写。

数据库当前为schema17，备份为格式8/snapshot2，**明确声明amountFormatVersion=1**。容器升级用于保存分币种账户，不代表Money V2最小单位格式已经启用。旧格式7先验证原始校验，再兼容恢复；未完成的最小单位迁移产物仍被拒绝激活。

已通过专项：`return-currency-isolation-test.js`、`return-account-review-test.js`、`return-account-edge-test.js`两引擎，覆盖原始失败、正常抵扣、多币种余额、三轮删除恢复、同名身份、导入清理、就绪重检、管理员确认及备份往返。六个入口已纳入test:all，后续总回归为144阶段。实际UI证据`business-manager-remediation-ui-JH1PQ6`含USD退货流水和切换至NGN零余额。

独立复审发现并复现的历史补正漏更新、旧导入残留、同名账户混用、混币流水和review无法解除均已修复，并得到独立复测或新增专项证据。最新整体测试仍以完成日志为准。

本次测试失败分类：旧版本号/函数签名断言更新为当前协议；重复姓名夹具的单一账户查询明确指定客户ID。压测夹具补充真实的NGN期初币种和现有退货对应余额，不放宽产品校验。测试目录改为系统临时目录，避免工作区清理器与并行压力测试互相干扰。

续作最新验证：10万单压力再次通过，日志`business-manager-return-accounts-100k-recheck-ef3fbe5b5ecf4b95ba485111b9b6bae8.log`。总回归末段遇到冒烟夹具替换遗漏新账户清理/币种信息；已在既有、仅测试环境可用的fixtureReset路径补齐，不影响正常旧备份的未知币种核对。单独`test:smoke`已完整通过；最新整轮仍需从头重跑，不能沿用此前138阶段日志当作最终144阶段验收。

Money V2剩余工作依然是实际实现：全业务金额以最小单位保存、十进制字符串接口、全部计算/汇总/导出适配和完整兼容迁移。不能将schema17、备份8或专项通过写成“全量小数金额已支持”。

## 最新验收状态（2026-10-02）

- 一次从头到尾的 `TEST_ALL_PASS`：临时日志 `business-manager-remediation-clean-906c356307264db5b8b9914828c6eceb.log`。该次之后独立复审又修复了循环余额和预检缺陷，不能将其称为最终交付验收。
- `test:stress:max` 的10万单通过：`business-manager-remediation-100k-6019d306b53b459580534f366abbd4fb.log`。覆盖SQL分页/统计、各页面与维护操作；未以压力通过代替财务守恒测试。
- 13个依赖目录最终审计均0漏洞：`business-manager-remediation-dependency-audit-vTKvu4/results.json`。
- 第二次完整回归停止在R06跨午夜测试夹具：规则按Africa/Lagos生效，而夹具用了Asia/Shanghai本机日期。已改用业务日期安排规则，仍独立验证移动端日期不能被前端伪造；专项通过。
- 后续整轮138阶段已得到 `TEST_ALL_PASS`：`business-manager-remediation-final-pass-8a9378654f2a49d8b80596aab23a4600.log`。新增跨币种退货专项仍失败，因此整套方案验收不通过。

独立复审两轮覆盖金额契约、迁移预检和订单生命周期。第一轮找出钱包循环增款、V2部分退货超冲销/越界和展示快照冲突；第二轮确认钱包/累计退货修复，并补出嵌套币种、子表/父快照不一致、商品引用及缺失集合。修复后专项见`historical-money-lifecycle-test.js`与`money-migration-preview-test.js`；迁移全容器审查仍未完成。

**确认仍存在的业务缺陷：跨币种退货余额。** USD退货余额1000可被NGN订单按1000抵扣，因为当前`returnBalance`仍是未分币种的标量。已经进入FIN-02/MONEY-V2未完成清单，不能宣称全部财务问题关闭；不得发布本轮代码或用预检产物升级正式账本。

钱包循环反例旧行为证据`business-manager-historical-money-EQ5oQ9`；修复后两引擎`business-manager-historical-money-Xk39Pu`、`business-manager-historical-money-cZbZfS`。仅阻止后续重复增款，未自动改写历史账本。

原用户备份实际隔离恢复验证：`business-manager-backup-compatibility-eB0zVt`（sql.js）和`business-manager-backup-compatibility-2BYveI`（native）均通过，17单、1条付款、16张待收款、3个规则版本保持一致；预约生效日期/规则快照未改，原文件SHA256未变。测试入口`remediation-backup-compatibility-test.js --backup=<原文件>`；仅写入随机临时数据库。

真实AI两个下拉框及选路再授权的DPI证据：125% `business-manager-remediation-ui-jpoRWv`、150% `business-manager-remediation-ui-zflTJe`、200% `business-manager-remediation-ui-wUmLZz`。同时验证实际`devicePixelRatio`、窗口调整、输入增高、切页清理、取消不发送以及选定供应商获得明细。几何采样等待菜单动画及当前锚点的rAF定位完成；Windows尺寸允许最多2个CSS像素的DIP换算误差，不放宽菜单4–8像素间距断言。

未关闭用例可独立执行：`node scripts/return-currency-isolation-test.js`（失败证据`business-manager-return-currency-CGxZk5`）及`--native`（`business-manager-return-currency-c3oRaE`）。该专项目前未并入常规138阶段；交付前必须修复并纳入总回归，不能将常规TEST_ALL_PASS描述为全量缺陷关闭。

## 本次续作新增（2026-10-01）

继续发现并修复 FIN-02 的同类路径：USD 旧单在公司切换 NGN 后，删除把未收 51 写成 100，退货按 NGN 步长拒绝，恢复生成的收款明细也带错币种。原单本金、余额、收款/分摊/冲销的关系表写入现在保留已入账整数；删除、恢复、作废调整携带原单币种。关联退货使用原单价与数量的精确乘积，不重复取整。

桌面收款、欠款卡片、收款确认及明细账户选择改用原单币种；订单/退货行编辑器接受文档币种。实际 Electron 已完成 USD102 订单在 NGN 公司配置下收款51、剩余51、打开退货单仍显示 $51 的操作。

证据：
- 旧行为失败：`business-manager-historical-money-HYcGkV`（删除/退货）、`business-manager-historical-money-J7asyl`（恢复币种）、`business-manager-remediation-ui-6IkkOA`（收款步长）。
- 修复验证：`business-manager-historical-money-bdofcH`（sql.js），native 前一轮 `business-manager-historical-money-GLKBSQ`；最终完整回归仍需重跑。
- 实际 UI：`business-manager-remediation-ui-dDH0Xc`，含收款确认/退货截图，AI 明细、失效授权、下拉框和导出会话专项通过。
- `scripts/money-v2-commission-test.js`：在现有佣金引擎增加受可信格式参数保护的 V2 归一化，覆盖阶梯、组件、兑现、分摊和退货守恒。旧规则迁移可保留原舍入量级；尚未接通持久化。

`test:all` 已补入迁移预检、旧读取器保护、云备份迁移、佣金回收/关闭账期和历史金额生命周期测试。新增用例的“旧实现失败”保留于临时证据目录。

## 已取得的专项证据

审查原始证据目录：`C:/Users/yh/AppData/Local/Temp/business-manager-readonly-audit-7818ecb56a424b92b74e1860dbd80cf4`。原始输入和报告保留。

| 专项 | 当前通过目录（均位于系统临时目录） | 旧源码对照 |
|---|---|---|
| 清单数量/上限、日期、比例、缓存、流协议、CI | `business-manager-remediation-core-5oqmcd` | `business-manager-remediation-core-ponvtO` 对应旧行为失败 |
| 销售范围、分页、筛选、清单事务 | `business-manager-remediation-db-psfH6X` / `business-manager-remediation-db-5fDMDD` | `business-manager-remediation-db-1LkKz6`；新确认协议本身不作为旧实现反例，原复现见审查报告 |
| USD 51 原单切换公司币种后收款与 SQL/快照 | `business-manager-remediation-db-y9MFyB`（sql.js） | 原始 `finance-probes`；native 追加案例待再跑 |
| UTC 授权、更新正文超时、备份账号隔离、授权令牌 | `business-manager-remediation-lifecycle-9DrJOo` | `business-manager-remediation-lifecycle-4Ugme5`；令牌为新能力，不把旧源码缺模块算作原缺陷复现 |
| 真实 Electron IPC：AI 明细/排行/失效、导出退出、下拉框 | `business-manager-remediation-ui-T3W8e4` | 原始 IPC/页面复现见审查目录 |
| 本地 D1/R2：续费小时、并发审计、不可变清单 | `business-manager-remediation-cloud-64WjO0` | 原始 cloud-lifecycle 复现 |

目录后缀表示一次独立运行；后续修改仍须重新验证。`closure.json` 未将这些记录当作全量关闭。

## 独立复审追加

已复审并修复：JSON 回退的截断回答、Ollama done_reason、授权后供应商 URL 被更改、输入意图改变导致自动选择另一供应商时的新确认、云恢复使临时授权失效、清单上传失败后的租约清理记录。

JSON/Ollama 和供应商 URL 改变已有专项通过证据；选路变化的实际确认交互、所有恢复入口、清理租约故障/重试路径仍需追加验证。

## 金额工作边界

`src/shared/money.js` 新增 V2 显式币种编解码、BigInt 运算和尾差分配；`scripts/money-v2-codec-test.js` 已通过。新代码不读取可变的 activeCurrencyCode。尚未把整库、备份、API、UI、报表和佣金引擎切换为最小单位；schema 仍为 16、完整备份仍为 7。不能宣称已全面支持非 NGN 小数金额。

旧单币种保护正在单独修复：新订单独立保存 currencyCode；收款上限按原单未收余额；持久化本金、行金额和收款不再按当前公司币种重舍入。无法证明历史币种时拒绝猜测。完整跨币种余额、退货、佣金和历史迁移仍待完成。

## 回归失败分类

- `test:smoke`、`test:full` 与 `test:mobile` 在前轮已通过；本次新增改动后仍需完整重跑。
- 月界问题已修复：规则匹配按公司业务时区处理时间戳，日期字符串仍按业务日期处理；页面默认期间与佣金记账期间一致。保留原冒烟断言，已得到 SMOKE_TEST_PASS。
- 新专项两处最初调用签名错误已修正测试夹具；下拉框初次测到的是开启动画坐标，改为等待真实动画结束后核验最终位置。
- 新版 npm 不接受旧 rebuild CLI 参数，改为项目内 electron-rebuild 脚本。Electron43.5.0 实测存在原生清理崩溃，更新43.7.7并重建SQLite后通过native/真实UI专项；ABI148。
- 早期续跑曾停止于过时的打包预检断言；更新为检查实际 rebuild 脚本后，PACKAGING_PREFLIGHT_PASS。后续从头整轮已通过，见本文件最新验收状态。
- 期间修复了测试夹具问题：scope-aliases 固定业务测试月份；AI 模拟补权限预览接口和流终止标志；最小云数据库夹具补齐新迁移列。未为通过测试改动产品规则。
- 本次 UI 初测等待打印预览超时是测试流程错误：实际页面先询问是否打印。收款币种专项采用既有 suppressPrintPrompt 选项，不把它记为软件缺陷。
- Wrangler 升级要求同步 workers-types；Miniflare 5 使用官方 convertV4MiniflareOptions 适配原隔离测试配置。升级后的 D1/R2 专项通过。

## 依赖变化

Electron 43.7.7、better-sqlite3 12.11.1、csv-parse 7.0.3、js-yaml 4.3.2、undici 7.29.1/6.28.1、fast-uri 3.1.8、vitest 4.1.11、wrangler 4.143.1、workers-types 5.20260930.2；brace-expansion 按既有主版本固定到 1.1.21/2.1.7/5.0.12。未运行 audit fix --force。八个已升级目录的安装审计显示 0 漏洞，仍需最终审计和完整回归。

## 上轮已实现、尚待最终验收

- FIN-03：联动撤销佣金支付已实现；精确付款关联、回收偏移、关闭资金账期、账户范围、重复撤销、重算复核后再支付均已做双引擎专项。
- CLOUD-03/07：SQLite 持久化 generation 与所有恢复入口已接通；云端注册/CAS、镜像、实时响应、上传、旧 outbox 和备份去重使用 generation。仍需完整交错时序复审。
- CLOUD-05：主机转移、Tunnel绑定最终检查、旧Tunnel持久化退役队列已实现。本地D1/签名是真实运行，Cloudflare外部API是模拟，未部署或调用生产修改。
- 不可变备份清单重包装：本地D1/R2验证并发、读回失败、提交结果未知以及租约清理后的迟到提交。
- 金额预检/旧读取器保护仅为未启用的准备工具，不能将拟议格式8备份直接用于生产。

## 主要未完成项

- MONEY-V2：金额字段清单、所有边界适配、整库/备份迁移、旧客户端隔离和管理员核对工具。
- FIN-02：跨币种余额、汇总/打印等其余历史币种路径仍需检查，不能以单个修复用例代表全部关闭。
- CLOUD：主机转移失败时新建但未绑定Tunnel的清理，以及实时/销售上传交错路径继续复审。
- 其余已改页面的真实乱序失败、打印生命周期与移动端专项；完整回归、10 万订单压力测试和第二轮独立复审。

本记录只是进度与证据索引，不是最终验收报告。
