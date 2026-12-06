# 发布证据与源码冻结

`publish-release.js` 只发布 internal，且在 R2 上传或发布请求之前执行 `release-evidence.js`。`promote-release-stable.js` 先校验同一证据包里的 internal 安装、升级、恢复和完整下载结果，再比对在线 internal 的安装包 SHA-512；不重新构建。环境变量中的“通过”标志不能替代这些记录。

## 冻结与执行记录

所有确认问题和逐文件复核结束后，使用新的证据目录。旧失败结果不得覆盖。先执行：

```powershell
node scripts/release-source-snapshot.js --output=dist/release-evidence/source.json
node scripts/run-all-tests.js --report=dist/release-evidence/regression.json
node scripts/record-release-command.js --command=syntax-main --output=dist/release-evidence/commands/syntax-main.json
```

单项记录器只接受 `syntax-main`、`syntax-store`、`syntax-mobile`、`brand`、`smoke`、`full`、`mobile`、`stress100k`。每项均需实际执行；它保存退出状态、原始日志及执行前后的源码清单。`--from-step` 的续跑仍记为 partial，不能替代完整 `test:all`。

源码清单包含桌面、数据库、云端、脚本、构建源、文档、CI 和依赖锁文件，包含未提交的有效源码。指定构建输出、安装依赖目录及自动生成的 Worker 类型单列为生成产物，不充当已审源码。清单会检测新增、删除和内容变化；只生成哈希不代表完成审查。界面性能及稳定性脚本使用同一清单。冻结后改动这些文件，需要重新执行依赖该冻结的验收。

实际 UI 冷热压测各使用完整 13 场景、至少 30 次。证据门重新核对每次动作的时间、正确性记录、启动、反馈及完整进程内存采样，而不是只读取汇总中的 `passed`。10 万和 20 万均须有当前独立 SQL 检查。稳定性必须真实持续至少八小时，并具备三客户端、真实移动页面、完整备份/桌面写入/移动请求重叠、跨日跨月和内存稳态原始证据。

每个动作和进程会话都必须落在冻结后的本轮执行区间，动作还必须落在其所属进程的启动完成与退出开始之间。步骤和动作的 `durationMs` 必须与原始开始/结束时间吻合。稳定阶段的八小时开始/结束时间也必须位于外层执行时间内；不能用当前的一秒报告包裹过去或未来的八小时记录。重复的动作、周期、请求或反馈不能充当更多尝试。每种桌面场景的 `correctness` 必须保留对应的订单编号、页码/独立总数、商品/付款行数或金额/币种结果；空对象和一个通过标志不能替代核验结果。

当前正式桌面 UI 与稳定性中的真实移动浏览器 UI 使用 `timingProtocol: "trusted-click-paint-v2"`。渲染器 document capture listener 只接受 `isTrusted` 事件，在驱动发起点击前开始观察，记录第一个真实点击为 `initialClick`；其中只有 `at`、`interaction: "click"`、`trusted: true`、静态 `targetKind` 和按钮白名单 `targetId`，不保存表单值或目标上的业务编号。每个场景必须匹配自己的首个控件类型，且该点击必须与动作反馈中的第一个点击逐项一致。`startedAt` 必须精确等于 `initialClick.at`；保持原确认标题、可操作按钮、隐藏弹窗和正确 DOM 等待，完成后由渲染器的两次 requestAnimationFrame 返回 following-paint epoch。`endedAt` 必须精确等于这个 `paintAt`。动作前及该 paint 同帧的可见/焦点状态必须有效。界面耗时仍按正确结果显示的每场景 P95 ≤ 2 秒、单次 ≤ 5 秒计算。

原自动化包络以 `driverStartedAt`、`driverEndedAt`、`driverDurationMs` 保留，不能拿它的开始/结束替换实际点击和绘制。表单输入等准备工作以 `preparationStartedAt`、`preparationEndedAt`、`preparationMs` 和 `preparationFeedback` 单独保留；准备结束前先等待其 following paint。门同时核对这两个包络的实际耗时、因果顺序和所属的已就绪进程，点击至结果绘制必须包含在 driver 包络内；同一 UI 会话的连续动作不得重用或重叠这些时间段。人的录入时长不计入点击保存的完成时长，实际录入的响应反馈仍必须保留。输入和点击反馈均保留可信事件的静态目标元数据，反馈结束必须落在各自准备/动作区间内；准备和动作反馈一并计算，分别检查 input 与 click 的 P95 ≤ 100ms，不能用大量快点击掩盖慢输入，也不能重复同一事件增加样本量。下单、收款、零收款、历史编辑和关联退货每次都必须有准备阶段的输入反馈。

新字段直接写入原始 JSONL，报告不能事后补造或改写；稳定性还会将准备及动作反馈与原始 surface 反馈逐项比对。API 请求继续使用请求开始/结束的原时钟，不套用 UI 点击协议。旧诊断和失败记录保持原始时间、来源及资格声明；旧协议不能满足当前正式门，不可事后改成新的点击计时。离线合成模型的协议一致性测试仍是 `acceptanceEvidence: false`，不能替代重新冻结后的真实运行。

正式 UI 和稳定性运行开始前，使用 `--release-proof` 对本轮隔离库重新核验：

```powershell
node scripts/scale-fixture-verify.js --fixture=<隔离目录中的fixture.json> --release-proof
```

独立 SQL 报告记录 `fixtureIdentity`：`manifestSha256`、`databaseSha256`、`databaseBytes`、`walSha256`、`walBytes`、`ledgerGeneration` 和 `orderCount`。没有非空 WAL 时，其哈希为 `null`、字节数为 `0`；存在 WAL 时必须一起计算，不能只哈希主数据库。校验器在核验期间检查文件是否改变，并保留更新核验元数据前后的 manifest 哈希。UI 使用更新后的 manifest 哈希和同一次 SQL 报告的哈希 `independentSqlSha256`。

正式 UI/稳定性驱动在任何应用启动和业务变更前，整轮只重新计算一次数据库/WAL 身份，并与该 SQL 报告比对；每个冷启动进程不重算大库哈希。`--sanity` 不执行这项大库哈希，也不能用于发布验收。核验后发生的正常订单新增、付款、退货和编辑会改变数据文件，不能把后置数据库哈希差异记作源码变化。后续独立稳定性运行需要重新生成其自身的初始 SQL 身份；记录中的订单数允许高于原分级，但不得低于 10 万/20 万。

进程内存记录必须含实际 PID/启动时间、各进程 WS/private 字节与合计。门会重新求和并检查同一会话的根进程身份；冷启动内存只能来自该进程存在的时间。八小时合计内存由原始桌面和移动浏览器样本相加，移动样本还需符合现有 15 秒新鲜度。完整内存样本最大间隔仍为 30 秒；前 20～50 分钟和末 30 分钟的稳态中位数增长按 10% 边界重新计算。桌面动作、真实移动页面和各客户端的读写记录必须覆盖混合阶段，不能只在前 30 秒做业务，再单独采八小时内存；当前一分钟业务轮转的原始动作记录允许最多两分钟覆盖空档。

界面动作原始 JSONL 与报告逐字段比对。只有后续 trace 汇总添加的 `sample.sql` 可以作为派生字段补充，不能借此增删其他动作字段。每个独立移动客户端必须在同一个真实完整备份 copy 窗口内，与真实桌面业务写入 span 形成交集；保留既定的逐客户端交集标准。

## 证据包格式

索引为 `format: 1`、`kind: "release-evidence-index"`。它引用的文件必须位于同一证据包内；引用格式是 `{ "path": "相对路径", "sha256": "文件的真实 SHA-256" }`。不要在证据包中放入密钥、客户账本或 D1 业务备份；保留这些文件的哈希和经过脱敏的实际执行记录。

索引字段与来源如下：

| 字段 | 内容 |
| --- | --- |
| `source` | `release-source-snapshot.js` 生成的冻结记录 |
| `review` | `complete-release-review` 逐文件清单；每个文件有准确哈希、审查者、入口、规则、证据及未解决问题；修复项还需独立审查者和专项回归 |
| `regression` | `run-all-tests.js --report` 的完整执行结果 |
| `commands` | 八个单项命令结果的引用数组 |
| `performance` | 10 万、20 万两项，分别包含 `tier`、`report`、`samples`、`memory`、`sql` 引用 |
| `stability` | `report`、本轮初始 `sql`、`crossMonth` 和 `files`；后者包含 samples、memory、feedback、mobile-requests、mobile-ui、writer-spans、backup-progress、events 原始 JSONL 引用；events 保留登录和周期明细 |
| `artifacts` | 每个待发布版本的 `file`、`contract`、`manifest` 引用；安装包及其 `.data-contract.json` 来自实际构建，清单为该包的 latest.yml |
| `installations` | `actual-install-upgrade-evidence`，包含实际 schema 17/18/19 来源、首次安装、失败升级恢复，以及验收过的安装包版本/SHA-512 |
| `staging` | `staging-compatibility-evidence`，包含 D1 备份、迁移、新旧客户端、授权、备份恢复及后台/官网检查 |
| `production` | `production-compatibility-evidence`，包含 D1 备份、迁移、新旧客户端及健康检查 |
| `internal` | stable 提升时必需的 `internal-release-acceptance`，包含完整下载、实际安装/升级/恢复、签名元数据、官网服务检查及安装包版本/大小/SHA-512 |

阶段记录的 `checks` 项使用 `name`、`execution: "actual"`、实际结果 `passed` 和非空 `evidence` 引用；阶段名称必须与校验器中的必需检查相符。阶段记录绑定 `sourceSha256`，保留开始与结束时间。不能把模拟安装、单元测试或仅建立空表的 schema 标记为实际升级来源。

每个阶段引用的执行 JSON 必须使用 `format: 1`、`kind: "actual-release-stage-check"`，并保留 `stage`（外层阶段的 kind）、`name`、`execution`、`sourceSha256`、实际时间/耗时、`producer`、`artifacts`、`assertions` 和 `observations`。门会读取该 JSON 内容；只对一个日志算哈希、或外层写“通过”都不够。producer 保存实际工具、类型和退出码；每个 assertion 保存不同的名称及实际 `expected`/`actual`，内容必须一致且含可核对的数量、金额、标识或摘要。原始附件可放在 `attachments` 引用数组中。

阶段汇总和原始执行中的安装包 `version`、`sha512`、`fileSize` 都必须匹配证据包中实际文件；每个必需检查都需覆盖待验收版本。observations 的必需内容如下：

| 检查 | 原始执行观察值 |
| --- | --- |
| schema17/18/19、actual-upgrade | `sourceDatabase` 含 `origin: "actual-installed-ledger"`、原应用版本、实际 schema、SHA-256、字节数和非零 `businessRows`；`businessComparison` 依据现有升级差分的 expected/actual 业务投影核验 |
| schema 检查、fresh-install、actual-install、actual-upgrade | 实际 Windows installer、退出码、`outcome` 和匹配目标包的 `dataContract`；高 schema 来源受到兼容保护时记录 `compatibility-protected` 和保护错误码 |
| failed-upgrade-recovery | 实际原安装账本、升级失败码和与原账本匹配的恢复文件 SHA-256 |
| full-download | 完整下载后的 `downloadedSha512`、`downloadedBytes`，与待提升 internal 包一致 |
| d1-backup、backup-restore、actual-restore | 输入 `backup` 的完整 SHA-256/字节数与 `verifiedSha256`/`verifiedBytes` 一致；D1 标识或下述实际恢复语义证据 |
| migrations | `beforeMigrations`/`afterMigrations` 实际清单、无退化及零外键违规 |
| legacy-client、v2-client、authorization、admin-site、health、site-service-health | 实际 URL、响应大小、expectedStatus/status；新旧客户端的金额格式分别为 1/2；授权同时有成功响应和 401/403 拒绝响应 |
| signature-metadata | 经过实际签名核验的 payload 摘要和准确的安装包版本、SHA-512、大小 |

`businessComparison` 的 comparator 指向冻结的既有差分脚本及其 SHA-256。结构升级和恢复使用 `order-pricing-installed-upgrade-test.js`/`audit26-upgrade-runtime-test.cjs` 的原字段投影；金额升级可使用 `audit26-installed-upgrade-test.js`/`money-backup-restore-test.js` 的 major-to-minor 口径。expected 来自输入业务及该脚本的实际转换规则，actual 来自结果库的同一业务投影，分别核对 orders、payments、funds、stock、snapshots 的数量和摘要。新增列、派生汇总、恢复审计、安装标记、账本/移动代次和本机恢复密保按其明确规则另验；不能对整个 SQLite 文件或完整 JSON 直接要求相同哈希。

`backup-restore`/`actual-restore` 另外记录 `generations.ledger` 与 `generations.mobile` 的 before/backup/after，结果须新生成且不能沿用当前或备份代次。`localCredentials` 核对本机恢复问题、答案哈希、恢复码哈希投影的 expected/actual 摘要和行数，只输出摘要；business-json 的备份密保行数须为零，SQLite 输入中的本机记录不能覆盖当前密保。`numberCounters` 和 `sequences` 都保留 before/backup/after，结果高水位须覆盖当前及备份的同一归属键。实际记录的安装标记须保留；恢复审计可单列输入行数、结果行数和本次操作匹配行数。恢复文件的 `restoredSha256` 是诊断值，可以与输入备份不同。failed-upgrade-recovery 从原物理安全副本回滚时仍严格核对该原副本的文件哈希。

跨日/跨月索引引用的原始结果使用 `format: 1`、`kind: "controlled-business-boundary-execution"`，包含匹配检查项的 `boundary`、当前完整 `sourceSha256`、`independent: true`、实际执行时间/耗时、非零 `checkedBusinessRows`、`businessDates.before`/`after` 和非空 `assertions`（独立业务预期/实际结果）。跨月检查的两个业务日期必须真的跨月；业务日期可来自受控历史场景，实际执行时间仍必须在源码冻结之后。正式稳定性 preflight 先检查引用的内容和当前源码，最终发布门再按索引的真实冻结时间复核。只引用一个 `passed: true` 的普通回归结果不能替代边界执行；旧结果应保留并重新执行所需检查，不可补写日期冒充新运行。

生产兼容验收必须开始于 staging 验收完成之后；internal 安装/下载验收必须开始于生产兼容验收完成之后。stable 仍提升同一个已完整下载和安装验收的 internal 哈希。

除命令日志相对其命令结果文件、跨月引用相对其跨月索引外，引用均相对顶层索引目录。可以复制或硬链接已完成的测试证据来组成包；复制后哈希必须不变。审查覆盖和阶段记录仍需如实整理，校验器不会自动把未审文件或缺失检查标为通过。

## 构建与发布

构建结束时，`build-nsis.js` 核对前后源码一致，并将源码清单写入安装包的 `.data-contract.json`。通过 `BUSINESS_MANAGER_BUILD_MODE` 选择 bridge、v2-compat 或 v2；同一冻结源码的已批准版本可通过 `BUSINESS_MANAGER_BUILD_VERSION` 设置，避免为桥接、过渡、目标包反复改动 package.json。对每个包分别完成实际安装升级矩阵后，才能用于发布。

先只检查证据：

```powershell
node scripts/release-evidence.js --index=dist/release-evidence/index.json --phase=internal --version=0.1.58
```

发布入口要求 `BUSINESS_MANAGER_RELEASE_EVIDENCE` 指向索引。`BUSINESS_MANAGER_RELEASE_VERSION` 选择已验收的具体版本，缺省为 package.json。本地构建目录默认仍为 `dist/nsis`；证据包可按 `artifacts/<version>/BusinessManager-Setup-<version>.exe`、同名 `.data-contract.json` 和 `latest.yml` 组织，并将 `BUSINESS_MANAGER_RELEASE_ARTIFACT_ROOT` 指向 `artifacts`。

GitHub 发布工作流要求显式提供已有验收证据包的 Actions run ID 和 artifact 名称，下载到 `dist/validated-release`。工作流继续执行常规完整回归，但不重建已完成安装验收的安装包。单独推送 tag 不足以发布；没有完整证据时会明确失败。stable 操作保留线上 internal 文件键并核对完整下载哈希。

本轮正式验收尚未结束。本文件描述执行契约，不是任何版本已通过或已发布的声明。

`node scripts/release-evidence-test.js` 是离线拒绝逻辑回归。它用临时的合成源码、数据库声明、安装包字节和阶段记录建立连贯正例，再逐项破坏内容、时间和哈希关系；输出明确标注 `acceptanceEvidence: false`。这些测试及临时 bundle 不能充当实际性能、八小时运行、安装、staging 或发布证据。
