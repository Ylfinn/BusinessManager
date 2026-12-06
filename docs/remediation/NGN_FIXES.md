# 奈拉业务审查修复（2026-10-03）

本轮修复针对2026-10-02冻结源码审查的14项问题。金额V2、多币种小数升级继续暂停；桌面schema17、备份8/snapshot2、金额格式1不变。未发布安装包、未部署生产、未修改正式账本。

验收完成：14项在本轮约定范围内关闭。152阶段从头整轮`TEST_ALL_PASS`，10万订单`STRESS_TEST_PASS`，13个依赖目录审计均0告警；受检377份源码/配置/测试文件在整轮期间哈希未变。逐项机器可读记录见`ngn-closure.json`。

- 整轮日志：`C:/Users/yh/AppData/Local/Temp/business-manager-ngn-complete-3812577a331b4635bb0c091a1e510346.log`。
- 最终10万单：`C:/Users/yh/AppData/Local/Temp/business-manager-ngn-final-100k-5b6e82c40c4e4070b9e27e64b6df1138.log`。

## 修复与专项

| 审查问题 | 修改边界 | 回归入口 |
|---|---|---|
| 更新根误认/误删 | JS和安装器按已有标识/指针验证根；只清理已登记直接版本槽；保护Windows等价路径及上一稳定槽；平铺根按条目复制 | update-compatibility-test、update-installer-helper-test、update-launcher-test |
| 旧奈拉原始佣金阻止恢复 | 按表/字段区分原始REAL、已入账整数、数量及比例，原值往返 | ngn-core-test、ngn-business-test两引擎 |
| 恢复期间会话失效 | 选择、排队、下载和数据库最后替换前重新校验；取消流及临时文件；保留授权失效时恢复包入口 | ngn-ipc-test两引擎、cloud-backup-test |
| 后台注销后下载旧明细 | 会话/请求/账本代次约束，取消正文，密码确认及refresh也受原操作约束 | ngn-dashboard-lifecycle-test、cloud-dashboard-ui-test |
| 手工资金构造内部类型 | 主进程与数据库均只允许收入/支出，拒绝内部来源和关联字段；历史异常只列待核对 | ngn-core-test、ngn-ipc-test两引擎、finance-ledger-test |
| 首次配置被退货卡住 | 正式退货增加readiness门禁；历史工作台只允许纯无佣金、无订单引用的旧退货账本受控完成草稿 | ngn-business-test两引擎、commission-setup-test |
| 移动删除漏审计 | 事务内按订单查询相关审计，共用阻断规则 | ngn-business-test两引擎 |
| 改名后删除调整失效 | 同事务更新明确关联的调整身份并重建统计；旧错配通过历史核对处理 | ngn-business-test两引擎 |
| 续费与过期竞争 | 过期条件包含版本、原到期日及实际时间，竞争后重新读取 | remediation-cloud-test NGN-LICENSE-RACE |
| 后台正文无超时 | 超时覆盖完整正文读取，会话取消传播至reader | ngn-dashboard-lifecycle-test |
| 孤立Tunnel | 新增0019持久开通任务；唯一资源名、条件绑定、未知结果核对、幂等清理 | remediation-cloud-test CLOUD-05故障矩阵 |
| 账号暂停成功审计重复 | 账号状态操作标识绑定会话撤销和成功审计 | remediation-cloud-test NGN-ACCOUNT-AUDIT |
| 有效授权统计含过期 | 列表/详情/统计使用状态及到期共同判定 | remediation-cloud-test NGN-LICENSE-STATUS |
| AI期间错误 | 严格日历、起止顺序、相对年份和公司业务时区 | ngn-core-test、ai-core-test |

证书依赖固定为selfsigned5.5.0、@peculiar/x5091.14.2，移除node-forge。mobile-tls-test使用隔离测试生成的旧v3证书，确认有效证书无需更换；固定旧证书的测试时间避免其自然到期造成假失败。

启动备份测试改为观察真实热查询，验证不重复迁移，保留迁移前备份及格式拒绝专项；不再匹配完整源码条件字符串。

## 原始失败与验证范围

原始审查与未修复反例保存在系统临时目录`business-manager-ngn-readonly-audit-e6e974428df84e4bab01c0577b53e377`，包括findings.json及finance-review/cloud-review。

更新独立复审补出了大小写丢失回滚槽、数字平铺根被误认、源目录复制到自身子目录失败；完整链路最终复测`NUMERIC_FLAT_ROOT_COMPLETE_CHAIN_PASS`，证据`ngn-review-final-chain-JpkxbO`。只在隔离目录执行真实复制和清理，未运行实际安装程序。

原用户完整备份再次native隔离恢复：17单、1付款、16待收款、3规则版本保持，原SHA256不变，证据`business-manager-backup-compatibility-z4E3k8`。

专项通过不能替代最终整轮。过程中的失败已分别定位：AI权限夹具的本机/公司日期边界、恢复检查定时器未接入生命周期注册表、打包预检仍锁定旧依赖。前者调整夹具明确期间，后两者分别修正实现与版本校验；没有放宽业务断言。首次配置补救UI测试按实际成功提示完成确认，并等待开启动画后检查内容。最终整轮及10万单均已重新完成，见上述日志。

## 管理员核对流程

首次配置尚未确认时先维护主数据和库存，确认佣金后才提交正式订单/退货。已被旧版退货卡住时，进入数据管理的历史检查，预览原退货、规则摘要及证据，再确认立即启用。系统先备份、事务内复核revision和指纹；不重算旧退货、库存或余额。

财务调整的销售身份错配只能在证据唯一时修复关联。缺少必要关联的内部资金流水仅提示核对原凭证，不自动猜测、删除或补账。任何已有财务影响仍需通过既定调整流程。

## 外部限制

公网Cloudflare资源生命周期、生产供应商、真实安装升级及打印机硬件尚未实测，不能记作已通过。D1/R2使用隔离本地运行，外部Tunnel API使用可控制的故障模拟。
