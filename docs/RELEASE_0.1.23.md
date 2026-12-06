# 0.1.23 发布验收

0.1.23 已于 2026-09-14 09:43（北京时间）从 internal 提升至 stable，官网下载入口与完整安装包校验通过。经营后台安全页也已完成 staging、production 发布。保留原有未提交改动；本轮未对真实业务账本执行历史金额或库存补正。

## 本轮交付

| 页面或功能 | 最终行为与验证 |
| --- | --- |
| 授权与账户 | 改为上下分节的平面布局，去掉原来的左右卡片布局；真实 Electron 检查桌面与紧凑窗口。 |
| AI 模型选择 | 切换页面、AI 标签或销毁控件后关闭浮层，所属控件隐藏或移除也会清理；不会在其他页面残留模型选项。 |
| AI 模型检测 | 正文与流式探测预算由 16 提升为 512 token，仅在明确截断的空回复时提高至 2048 重试一次；支持结构化文本块，分别记录正文、流式与工具能力，保存失败状态。 |
| AI 异步编辑 | 迟到的检测结果不覆盖新选择的供应商或新编辑草稿；界面去除 IPC 错误包装并保留清晰失败提示。 |
| 网页安全记录 | 放到账号保护、退出云账号操作下方，按纵向顺序显示；80 组页面/尺寸检查及既有 14 种视口回归通过。 |
| 横屏购物车 | 订单摘要与提交操作进入标题右侧，下面商品每行一项；横屏、旋转及窄屏操作回归通过。 |
| 横屏佣金 | 月份控件进入标题栏，汇总在上、流水在下，选择流水后展开详情。 |
| 选购价格 | 按用户后续确认保留原规则：只有降价时显示原价和折扣；`renderGoodsCard()` 与本轮开始的实现一致。 |

使用教程已随桌面安装包更新。选购视图切换、分类悬浮、移动 v4 变价重新确认、公司/账本隔离及 B01–B23 修复继续保留；此前财务修复记录见 [RELEASE_0.1.22.md](RELEASE_0.1.22.md)。

## 验证证据

- 最终 `npm.cmd run test:all` 连续完成 111 个步骤，结果为 `TEST_ALL_PASS`，包含两种 SQLite 引擎、桌面 IPC、移动端、云本地集成和常规压力测试。
- 新增 `scripts/ai-provider-probe-test.js`、`scripts/ui-followup-desktop-test.js`，扩展移动工作区与 Dashboard UI 回归。测试使用隔离数据与受控响应，不向真实账本写测试业务。
- 对账号中已配置的 `agnes-2.0-flash` 发送固定的最小探测，旧代码实际返回 HTTP 200、`finish_reason=length`、正文 0 字符，复现 `AI_EMPTY_RESPONSE`；新代码使用 512 token 后返回正常正文、`finish_reason=stop`，耗时 1,373 ms。中间曾遇 HTTP 429，保留原记录并在冷却后复测；没有更改默认模型或密钥。这不代表所有模型或外部额度均经过实测。
- 冻结 99 个应用、数据库、启动器及 Dashboard 源文件。正式 NSIS 包内 84 个业务源码/数据库文件逐字节匹配，同时核对 native SQLite、sql.js WASM、cloudflared 和正式配置。
- Portable 构建、真实 GUI、原生 SQLite、schema 16、健康检查与自动备份通过；含 portable 的数据库架构审计通过。
- NSIS 专项完成 11 类升级布局、2 类维护模式、2 类失败回滚。0.1.22 正常升级、残留 committed 标记的连续升级及其回滚使用已发布 0.1.22 完整二进制；更早场景使用布局/schema 16 夹具，历史 schema 迁移由完整回归另行覆盖。
- 使用实际 0.1.22 程序生成旧库，再由正式 0.1.23 包内源码及运行时重放升级，18 张业务表、账本身份与 v4 待确认回执保持不变。全新数据目录启动也通过。
- 本轮未再次运行独立 100,000 订单压力测试；上一轮独立测量保留在 0.1.22 发布记录中。未另建 Windows 用户或虚拟机，也未穷举全部硬件、实体打印机和外部模型。

## 发布结果

| 项目 | 结果 |
| --- | --- |
| 安装包 | `BusinessManager-Setup-0.1.23.exe`，256,357,680 字节，`NotSigned` |
| internal / stable | 同一 R2 文件与 SHA-512；internal 校验通过后提升 stable，没有重建 |
| 线上安装包 | 发布元数据签名、更新清单、HEAD、缓存头、首尾 Range、完整下载大小与 SHA-512 全部通过 |
| 官网 | `/api/releases/latest` 显示 0.1.23、`windowsCodeSigned: false`；`/download/windows` 返回 302 至已验证安装包 |
| Dashboard staging | Worker 版本 `bc235778-f7f3-440a-9e89-d69fd11e8cd2` |
| Dashboard production | Worker 版本 `9ce9b055-cbe6-4f76-9d70-3f290e4daeb6`；线上 JS/CSS 与本地构建一致，nonce CSP 保留 |
| 云数据库与 API | 本轮无 D1 迁移，无 API Worker 或官网 Worker 重新部署 |
| 归档 | `dist/release-archive/0.1.23` 保存安装包、blockmap、清单、stable 元数据、源码指纹、发布完成记录与关键验收日志；此前版本归档保留 |

stable 登记时间：`2026-09-14T01:43:51.303Z`。

SHA-512：`KX/k7JbkAS/cgoUQrX+c789C4YrCGg0RJzNmdvFHudj6SyMRBK5HCRCWo/Q3SjXnw+IrzUbdWmEmleuPMbkdhw==`。

SHA-256：`aef8b4b0f4f90bb1592cff43d7978b6ed9e235abc9d5c02df91608fd4560c43d`。

临时证据根目录：`C:/Users/yh/AppData/Local/Temp/business-manager-ui-followup-khVUrf`。关键日志为 `test-all.log`、`nsis-e2e.log`、`packaged-upgrade.log`、`architecture-release.log`、`verify-internal.log`、`verify-stable.log`；线上核对为 `production-release-surface-verified.json`、`dashboard-production-verified.json`。真实模型复现与通过记录分别为 `agnes-live-probe.json`、`agnes-live-probe-fixed.json`。发布后文档修订不改变冻结源码和安装包。

下载：[Windows 安装包](https://falleaf.cc.cd/download/windows)。安装桌面更新后刷新移动下单页面；网页经营后台直接刷新即可。Windows 沿用已批准的未签名发行方式，安装时可能显示“未知发布者”；发布元数据签名与安装包哈希另行验证。
