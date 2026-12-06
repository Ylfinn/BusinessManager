# 0.1.22 发布验收

0.1.22 已于 2026-09-14 04:34（北京时间）从 internal 提升至 stable，官网与下载入口校验通过。发布基于保留原有未提交改动的工作区；B01–B23 的第一阶段验收见 [FIX23_VALIDATION.md](FIX23_VALIDATION.md)。本次所有业务、安装和故障测试使用隔离目录；正式历史账本没有被自动补正。

## 发布复审补充修复

| 边界 | 修复及验证 |
| --- | --- |
| 移动待确认草稿 | 优先查回执；改选客户或数量后明确展示原订单，确认后才重试。成功时保留后续草稿和未提交行。真实 HTTPS、SQLite、Chromium 覆盖断网前失败、丢成功响应、变价、取消确认及零数量缺货行。 |
| SQLite 权威读取 | 启动和旧库读取直接使用关系表，移动创建/删除同事务标记快照过期。两引擎验证旧版漏标记的快照不会隐藏订单或恢复旧库存。 |
| 派生算法迁移 | 检查算法版本 2，旧版汇总事务性重建；注入失败时整笔回滚，原单金额不变，不在每次加载重建。 |
| 无变化保存 | 统一销售代表工资字段的持久化形状，避免关系表读回后的默认值使兼容快照重复改写。持久化回归通过。 |
| 退货来源 | 最终事务拒绝清空、漏传或更换已关联原单；错误提交不改变账户、库存、编号或审计。后续合法退货与佣金余额一致。 |
| 结算后追补 | 已结算客户/币种/期拒绝再追加待付权益；允许在未结算开放期追补。旧版遗漏进入管理员人工核对队列，结合实际支付凭证处理。 |
| 复核覆盖 | 生成、复核和关闭检查完整客户/币种覆盖，新增币种或客户须重新生成。涵盖追偿、历史补正、作废应付及月阶梯生命周期。 |
| 连续更新来源 | committed 标记不覆盖 current 稳定版本；安装器使用内嵌的新识别逻辑，旧 EXE 只作为解释器。空指针不能回落到工作目录，无法识别的版本明确记为 `legacy-unknown`。 |
| 安装隔离 | 仅停止安装根内的匹配进程，复核 PID、实际路径和启动时间；隔离安装测试不操作生产计划任务。 |

财务追加专项 `release-commission-coverage-test.js` 共 8 个场景，两引擎各通过；B01–B23 财务专项增加退货来源场景后为 20 个场景。独立财务代理在写入修复后受到服务限流，父任务接手阅读和执行测试；不能将其描述为代理独立完成了全部验收。此前移动/AI 独立复核被平台中断，真实本地业务回归已覆盖相应修改，但不宣称完整独立安全审计通过。

## 源码与回归记录

- 冻结 90 个应用源码、数据库、启动器及打包配置文件；便携包逐字节核对 84 个业务源码/数据库文件，另核对原生 SQLite、sql.js WASM 和 cloudflared。
- 最终冻结源码的 `npm.cmd run test:all` 连续完成 109 个步骤，结果为 `TEST_ALL_PASS`，不是以分段结果代替最终全量。此前的空格匹配断言和安装来源目录问题已修正，原失败日志保留；`full-regression-coverage.json` 核对最终步骤数和源码指纹。
- 便携包构建与真实 GUI 通过：原生 SQLite、schema 16、登录和账户控件。`database-architecture-audit.js --include-portable` 通过，正式 NSIS 包的原生 SQLite、健康检查及自动备份通过。
- 独立 100,000 订单压力通过。权威关系表首次/重复读取为 3,603/3,214 ms；单笔下单 81 ms，连续创建 50 单共 1,034 ms，销售代表资料编辑 30 ms。使用原生 SQLite，操作系统缓存未清空；这是本机数据集测量，不代表所有硬件。
- 真实 NSIS 安装专项通过 11 类升级布局、2 类维护模式、2 类启动失败回滚。0.1.21 正常升级、残留 committed 标记的连续升级及其失败回滚使用官方旧包完整二进制；更早版本使用对应布局与 schema 16 夹具，历史 schema 迁移另由完整回归验证。测试在本机 Windows 隔离目录及独立安装 GUID 下运行，未另建虚拟机或 Windows 用户；生产计划任务和其他同名进程状态未变。
- 从线上 0.1.21 真实 EXE 和 asar 生成旧账本后，用正式 0.1.22 包内源码与运行时重放升级：金额、库存、计数器、账本身份不变，实际 v2 回执仍可查询。旧程序生成原成交 1,000,000、退款 950,000 的全退案例，正式包重建后销售提成和业绩均为零，原单和退款不变。
- 教程、架构和维护文档同步断线重试、退货来源、账期覆盖及派生迁移规则；项目规则文件保持一致，未改写机器生成的全局记忆。

本次证据根目录：`C:/Users/yh/AppData/Local/Temp/business-manager-release-0122-WLPPrY`。最终日志为 `test-all-frozen-final.log`、`nsis-e2e-verified.log`、`stress-100k-frozen-final.log`、`packaged-upgrade-verified.log`、`architecture-packaged.log`、`verify-internal.log`、`verify-stable.log`。专项日志包括 `commission-coverage.log`、`mobile-retry-ui-final.log`、`launcher-empty-pointer-fixed.log`、`portable-build.log`、`portable-gui.log`。旧库位于 `actual-upgrade-fixture/`；正式包重放结果位于 `production-verified-package-upgrade/`。

## 发布状态

| 发布项 | 结果 |
| --- | --- |
| 安装包 | `BusinessManager-Setup-0.1.22.exe`，256,355,880 字节，`NotSigned` |
| 通道 | 先 internal 验证，再以同一 R2 文件、同一 SHA-512 提升 stable，没有重建 |
| 线上验证 | 两通道签名元数据、清单、HEAD、首尾 Range、完整下载大小与哈希均通过 |
| 官网 | `/api/releases/latest` 返回 0.1.22；`/download/windows` 返回 302，目标与已验证安装包一致；未签名状态正确显示 |
| 云部署 | 复用现有 API、官网和经营后台部署，本轮未进行云数据库迁移 |
| 归档 | `dist/release-archive/0.1.22` 保存安装包、blockmap、清单、stable 元数据及源码指纹；0.1.21 归档保留 |

SHA-512：`HXh+EDDSbdYw3IbogFHqMHJc9GDpM/7Dh85ixGe0kS9oJ6WW2bPQeABJIv/8cDAJEU2H1nQgSpp272Mv8nreXg==`。

下载：[Windows 0.1.22](https://falleaf.cc.cd/download/windows)。发布、提升及线上验证日志位于上述证据目录；stable 登记时间为 `2026-09-13T20:34:23.774Z`。

外部模型真实额度、付费 API、实体打印机以及所有 Windows 硬件组合不在本次穷举范围。Windows 延续既有明确批准的未签名发行流程，安装时可能显示“未知发布者”；发布元数据签名与文件哈希另行验证。历史金额、现金支付与库存补正仍需管理员在产品内预览和确认。
