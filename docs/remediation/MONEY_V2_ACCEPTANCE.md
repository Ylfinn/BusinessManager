# 金额 V2 与客户资金验收清单

2026-10-08 更正：下文保留 R21 当时的测试记录，后续全量审查确认了 AUD-01～AUD-26，不能再据此认定当前版本完成。当前修复、源码和安装物验收以 [AUD26 验收记录](AUDIT26_VALIDATION.md) 为准。旧十万订单脚本属于 V1 性能基线，不代替本轮新增 V2 十万订单实际路径。

2026-10-07。源码、迁移、客户资金、云端本地集成和隔离安装升级已完成验收。最终 R21 从头通过 257 项，退出0；压力和真实安装物测试均通过。详见 [交付证据](MONEY_V2_PROGRESS_20261007.md) 与 [机器可读记录](MONEY_V2_DELIVERY_20261007.json)。正式账本、正式安装和生产云端未修改，未发布。

| 数据流/边界 | 专项证据 | 结论 |
|---|---|---|
| 十进制字符串→最小单位→显示 | money-v2-codec / money-v2-policy / money-v2-ratio / money-v2-browser-codec / money-wire | 精度、对称取整、越界、普通数值与金额分离通过 |
| 商品/订单/收款/历史币种 | money-v2-runtime / order-money-boundaries / historical-money-lifecycle / money-v2-currency-profile | 两引擎专项通过；原单币种、历史尾款和新币种配置分别检查 |
| 商品比例/阶梯/高级组件/累计/退货 | money-v2-commission / money-v2-historical-rounding / money-v2-return-commission / money-v2-tier-return / money-v2-instant-return | 已有算法复用，历史舍入、零金额收款及分次退货守恒通过 |
| 到账/多单/预收/核销/退款 | customer-funds-runtime / customer-funds-sources / customer-funds-return | 两引擎通过；12,050＝10,000＋2,050、两笔50、银行只入一次 |
| 预占/追偿/更正/删除恢复 | customer-funds-order-lifecycle / customer-funds-recovery-offset / customer-funds-correction | 两引擎通过；来源冻结、资金去向、开关和反向记录约束 |
| 期初/合并/权限与历史身份 | customer-funds-opening / customer-funds-merge / money-v2-mobile-merge | 两引擎通过；继承资金不扩大原订单销售范围 |
| 桌面客户资金页面与 V2 输入 | customer-funds-ui / customer-funds-recovery-ui / money-v2-ui | 真实 Electron 交互通过；接口保留独立付款组成 |
| 统计/工资/账期/库存/样品/余额 | money-v2-reporting / money-v2-finance-report / money-v2-inventory / money-v2-nonorder / money-v2-accounts / money-v2-details | 各模块两引擎专项通过；按币种汇总、SQL/快照一致 |
| AI/移动/后台/打印和导出 | money-v2-ai / money-v2-mobile / money-v2-dashboard / cloud-money-ui / print-preview | 实际接口与渲染专项通过；旧页面写入拒绝 |
| 云端签名上传与分币种镜像 | cloud-dashboard-worker-security / cloud-dashboard-sales / cloud-money-query | 本地真实 D1/R2 和真实本地账本全模块快照通过；包括 USD12.34、NGN150、零位币种 |
| 备份/候选/原库与编号 | money-migration-preview / money-v2-candidate / money-runtime-boundary / money-reader-guard | 两引擎通过；不可变源、校验和、AI、本地认证、编号高水位 |
| V2 和旧备份恢复 | money-backup-restore / money-backup-ui / packaged-money-backup | 两引擎、真实 UI 及安装包通过；V2 往返、旧 JSON/加密恢复、派生设置兼容、资金清空确认、损坏任务与安全备份 |
| 延迟读取与权限撤销 | database-read-scope / money-api-session | 真实双窗口通过；角色、资金账户范围或账本代次变化后旧查询拒绝返回 |
| 管理员核对/权限/并发 | money-migration-tasks / money-migration-concurrency / money-migration-ui | 保存、重启、旧 revision、跨 generation、注销和普通角色拒绝 |
| 维护锁/替换/健康/恢复 | database-maintenance-lease / money-maintenance-controller / money-replacement / money-maintenance-window | 双引擎、强杀、ENOSPC、文件占用、已启用拒绝旧库覆盖 |
| 真正重启和启用 | money-maintenance-handoff | 真实退出→维护→启用→重启经营通过，V2测试开关关闭 |
| 正式新账本 | new-money-ledger / schema-consistency --v2 | 默认 V2 空账本，佣金确认前拒单，两引擎结构及健康检查 |
| 桥接/签名/旧启动器 | update-data-contract / release-upgrade-contract | 真实0.1.24校验器通过；旧签名与新契约分别验证，越过桥接拒绝 |
| 实际 NSIS 链路 | money-upgrade-install-test | 真实0.1.24→0.1.25桥接→0.1.26，维护迁移和重启经营通过；订单及收款金额精确转换 |
| 扩展安装与回滚 | update-nsis-e2e-test | 11个升级布局场景、2个维护场景、2个启动失败回滚场景通过；正式任务未改变 |
| 历史真实归档/新安装 | update-archived-install-test / new-money-install-test | 0.1.19–0.1.24 六份真实归档通过；真实新安装为空白 V2，关闭 V2 测试开关 |
| 整套从头回归/10万订单/万条来源 | test:all / test:stress:max / customer-funds-sources --stress=10000 | 最终 R21 从头257项通过；10万订单通过，native/sql.js各1万资金来源通过 |

原用户备份仍为17单、1付款、16待收、3规则版本，原文件哈希不变。4条底薪历史和1条商品价格历史需管理员证据确认，预检故意保持不可转换；开发测试不得代替这次真实业务确认。

当前接口、表及金额字段见 [MONEY_V2_CURRENT_SURFACES.json](MONEY_V2_CURRENT_SURFACES.json)；`MONEY_V2_SURFACES.json` 和 `MONEY_FIELDS.json` 仅为历史基线。证据副本及 SHA256 索引在 [dist/validation/money-v2-20261007](../../dist/validation/money-v2-20261007/)。操作与错误恢复见 [升级手册](../MONEY_V2_UPGRADE.md)。公网生产部署、正式客户账本迁移、真实硬件断电及所有 Windows/安全软件组合未计作通过；0.1.19以前仅有布局/schema夹具，不冒充真实归档。
