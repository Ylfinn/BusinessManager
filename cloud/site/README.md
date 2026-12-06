# 假发经营管理系统官网

`cloud/site` 是独立的简体中文产品官网，使用 Vite + TypeScript 构建，并由 Cloudflare Worker Static Assets 提供静态页面和两个同源公开接口。它不使用授权 API 的 D1、KV 或 R2 绑定，也不承载卖方控制台；卖方控制台仍位于 API Worker 的 `/seller/` 并由 Cloudflare Access 保护。

## 域名与环境

- staging：`https://staging.falleaf.cc.cd`，Worker 名称 `business-manager-site-staging`。
- production：`https://falleaf.cc.cd`，Worker 名称 `business-manager-site`。
- `https://www.falleaf.cc.cd/*` 在 production 由 Worker 以 308 重定向到根域名，并保留路径和查询参数。
- staging 响应带 `X-Robots-Tag: noindex, nofollow`；production 才允许索引。

staging 同时保留 Custom Domain 和精确的 `staging.falleaf.cc.cd/*` Route。Cloudflare Route 优先于 Custom Domain；缺少精确 Route 时，生产经营后台的 `*.falleaf.cc.cd/*` 会接管预发布官网，并通过生产 SITE 绑定返回错误的索引策略和下载环境。上线后同时核对 `X-Robots-Tag` 与发布摘要来源，不能只检查 HTTP 200。

production 不随普通 CI 或 staging 发布自动部署。只有 staging 的视觉、下载和安全头验收通过并获得明确确认后，才运行 production 部署。

## 本地开发与验证

```powershell
npm.cmd install --prefix cloud\site
npm.cmd --prefix cloud\site run build
npm.cmd --prefix cloud\site run check:ci
npm.cmd --prefix cloud\site run check
```

- `check:ci`：构建、TypeScript、Worker 单元测试和真实 Chrome/Edge 响应式交互测试。
- `check`：在 `check:ci` 之后执行 staging Wrangler dry-run，不发布线上状态。
- `npm.cmd run test:site`：从仓库根目录执行同一套站点回归。
- `SITE_UI_SCREENSHOT_DIR`：可选，将 390px、1440px 和 4K 全页截图写入指定的仓库外目录。
- `SITE_OG_OUTPUT`：可选，从真实网页渲染 1200×630 Open Graph 图片。

本地查看完整 Worker 行为：

```powershell
cd cloud\site
npm.cmd run build
npx.cmd wrangler dev --local --ip 127.0.0.1 --port 4174 --show-interactive-dev-session false
```

## 软件截图

官网只使用隔离测试数据库中的演示资料。重新生成桌面截图：

```powershell
npm.cmd run site:generate-media
```

脚本通过真实 Electron 页面生成订单、商品、库存和佣金截图，使用“演示客户/演示业务员”，并移除灵动岛中的局域网地址。移动端截图同样来自隔离的移动显示测试。不得用真实客户、电话、卡密、账户、二维码或局域网地址替换这些素材。

## 下载接口

- `GET /api/releases/latest`：服务端请求配置 API 的 stable Windows x64 发布信息，仅向浏览器返回版本号、文件大小、发布时间、更新说明和同源下载入口。
- `GET|HEAD /download/windows`：再次校验 stable 发布及 HTTPS 同源文件地址，再重定向至现有 API/R2 下载链路。

`available:false` 显示“即将开放”；上游超时、500、错误 JSON 或非法下载地址显示独立故障状态并允许重试。官网绝不自动降级到 internal 通道，也不在浏览器中暴露签名或发布后台字段。

当前 production 采用免费未签名 Windows stable 过渡策略。`WINDOWS_RELEASE_TRUST` 必须明确配置为 `unsigned`，下载按钮、版本状态和 FAQ 会在下载前披露“未知发布者”提示；未来取得可信证书后，只有在安装包 Authenticode 验证有效并将该配置切换为 `signed` 后，官网才可显示已签名状态。

## 部署与回滚

```powershell
cd cloud\site
npm.cmd run deploy:staging
```

部署后至少验证首页、`/api/releases/latest`、`/download/windows`、`/robots.txt`、`/sitemap.xml`、`/404-not-found`、CSP、安全头、移动端布局和真实 stable 文件的 HEAD/Range。当前 staging API 返回 `available:false` 时，“即将开放”是正确状态。

staging 回滚使用同一环境的 Wrangler 版本历史：

```powershell
npx.cmd wrangler versions list --env staging
npx.cmd wrangler rollback --env staging
```

production 发布命令存在但必须人工执行：

```powershell
npm.cmd run deploy:production
```

发布 production 前必须先确认 `api.falleaf.cc.cd`、production D1/R2、Cloudflare Access、密钥和 stable 安装包链路均已完成，并再次确认 `www` 重定向与根域名 canonical。
