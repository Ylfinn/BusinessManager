# Cloud Services

BusinessManager keeps each company's authoritative business database on its Windows computer. The Cloudflare layer provides account licensing, device authorization, disaster-recovery backups, update metadata and the seller recovery console. It does not merge databases between devices.

## Components

- `worker/`: Cloudflare Worker API, D1 migrations, R2 bindings and scheduled retention.
- `admin/`: seller-only console served at `/seller/` by the Worker and protected again inside the Worker by Cloudflare Access JWT validation.
- `site/`: independent public product website served by a separate Static Assets Worker; it has no D1/KV/R2 binding and never serves `/seller/`.
- D1: accounts, sessions, one-time license cards, licenses, devices, backup metadata, restore tokens, releases and audit records.
- R2 `BACKUPS`: encrypted backup chunks and manifests.
- R2 `RELEASES`: NSIS installers, blockmaps and `latest.yml`, authenticated by signed release metadata and the configured Windows signing policy.
- `dashboard/`: read-only responsive PWA served on tenant hosts such as `c-7f3a91.falleaf.cc.cd`; it proxies the API Worker and switches between live Tunnel data and D1 snapshots.

## Read-only Dashboard

The dashboard is deliberately separate from the public website and seller console. SQLite remains the authoritative business database. The desktop background agent writes only a small, transactional outbox marker and uploads sanitized, paged query projections to D1. The dashboard Worker first tries the tenant's live Tunnel and falls back to the D1 snapshot when the computer is offline.

Money V2 snapshots use explicit currency and decimal-string amounts. Migration 0020 adds separate minor-unit sales columns; legacy columns keep their prior units. Queries and rankings select a currency, and incomplete filtered mirrors do not claim complete totals. Migration/restore changes the ledger generation and requires recalibration.

The current unpublished desktop target uses schema 19, backup 10 and snapshot 4 with amount format 2. Migration 0024 adds order-pricing capability markers to the tenant and sales projection state. Pricing version 2 is accepted only after complete capability checks and signed recalibration; older money columns and snapshots retain their original meaning. A server without this capability pauses pricing synchronization instead of presenting an incomplete mirror as current.

Migration 0021 preserves the signed release data contract and bridge legacy signature. Clients without verified capability 3, including protocol-2 clients, receive the compatible bridge release from metadata and generic-feed routes. The bridge keeps its protocol-2 outer contract and installs a capability-3 launcher; the V2 target requires protocol/capability 3. Installation checks actual launcher resources and hashes. The publish script verifies the installer-specific `.data-contract.json`; promotion preserves the same checksum and contract.

Release selection also checks the readable database schema. Existing schema-18 V2 clients receive the `v2-compat` package with its 18/9/3 outer contract before the schema-19 target; they must not be sent an amount-format-1 bridge. The compatibility package updates the launcher and contract parser while retaining the existing ledger format. Activation of schema 19 requires the target program and explicit administrator maintenance confirmation. See [the upgrade guide](../docs/MONEY_V2_UPGRADE.md) and [order-pricing acceptance](../docs/ORDER_PRICING.md).

Required staging/production setup:

1. Apply all migrations through `0025_backup_large_restore.sql` with the existing repository migration command. Migration 0022 adds server operation identities, 0023 adds cloud-account security questions, 0024 adds order-pricing capability, and 0025 adds the bounded restore-claim identity and lease fields required by the large-backup client. This development task validates local D1/R2 only; production deployment requires its own authorization.
2. Deploy `cloud/worker` and `cloud/dashboard` to staging before production.
3. Configure `DASHBOARD_PROXY_SECRET` as the same Worker secret in both Workers. Never put it in the dashboard bundle.
4. Configure `DASHBOARD_MFA_KEY` and `CLOUDFLARE_TUNNEL_API_TOKEN` as Worker secrets. The Tunnel token is restricted to account Tunnel operations. A separate `CLOUDFLARE_DNS_API_TOKEN` is only needed if a future deployment chooses custom per-tenant CNAMEs; the current free setup uses the generated `*.cfargotunnel.com` endpoint and does not require it.
5. Set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`, `DASHBOARD_ROOT_DOMAIN` and `DASHBOARD_ROOT_ZONE` as environment variables.
6. Include `remoteDashboard` in the seller license feature list for accounts that should receive the dashboard.
7. Configure the desktop release with `dashboardEnabled: true` and ship a verified `cloudflared` binary path as `cloudflaredPath`.

The Worker routes are deployed, but wildcard routes do not create DNS records. The production dashboard uses the free-certificate-compatible one-level tenant host (`c-xxxxx.falleaf.cc.cd`). Staging uses the shared host `staging-dashboard.falleaf.cc.cd`. Keep these proxied CNAME records in the `falleaf.cc.cd` zone (the target may be any proxied hostname; the Worker route selects the request):

```text
*.falleaf.cc.cd CNAME  falleaf.cc.cd   Proxied
staging-dashboard.falleaf.cc.cd CNAME falleaf.cc.cd Proxied
```

The staging website also needs its exact `staging.falleaf.cc.cd/*` Route alongside the Custom Domain; otherwise the production dashboard wildcard wins and delegates it to the production SITE binding. Verify the staging `noindex` header and staging release origin, not just HTTP 200.

Dashboard HTML responses carry a fresh CSP nonce and `no-store` for HTTP caches so Cloudflare can attach that nonce to its injected detection scripts. The wrapper preserves trusted API/SITE CSP headers, including nonces already attached by the site Worker. Script `unsafe-inline` is not enabled, and Bot protection remains active. The PWA keeps only its static offline shell and assets, including the shared favicon; authenticated business responses remain outside that cache.

The production and staging API Workers are live at `https://api.falleaf.cc.cd` and `https://staging-api.falleaf.cc.cd`. The dedicated `CLOUDFLARE_TUNNEL_API_TOKEN` is configured in both environments with account Tunnel edit permission; the Worker still fails closed if it is removed or invalid. Never use the local Wrangler OAuth token as a Worker secret.

The first background-agent start provisions one Tunnel per licensed account and stores only the account-specific tunnel/live credentials in Windows secure storage. The tenant URL is shown in the desktop app under **云服务 → 授权与账户 → 云端只读后台** (for example, `https://c-xxxxx.falleaf.cc.cd`). Live reads use the Tunnel's generated `<UUID>.cfargotunnel.com` service endpoint; no nested wildcard certificate or per-tenant live DNS record is required. The API token used to provision tunnels is never shipped to clients. Dashboard sync, heartbeat and Tunnel provisioning require an active desktop device's Ed25519 signature and one-time nonce. The PWA caches only static assets and never stores business payloads. The `0.1.19` desktop source includes this signed protocol and the pinned, SHA-256-verified `cloudflared 2026.8.3` Windows runtime; installed clients receive these changes only after a corresponding desktop installer is published and installed.

Dashboard TOTP is optional. Accounts without an enabled factor enter with their cloud username and password; accounts that explicitly enable TOTP verify it once per browser session. Exports and security-setting changes require a password verification from the last 10 minutes. Incomplete historical TOTP setup rows never block password login.

The overview offers day/month/year totals and custom periods, anchored to today for live data or the mirror's capture day when offline. Sales details are ordered newest first; date filtering and customer purchase ranking run before cloud pagination. Period summaries use the complete bounded snapshot rather than the displayed page, and incomplete snapshots explicitly withhold full-period totals. Representative filters require a compatible live desktop query because daily mirror aggregates do not retain representative-level detail.

Web filter controls follow the desktop select/calendar styling and support keyboard selection. Picker drafts take effect on submission. Sales responses are associated with the applied filters, so entering trend details or changing filters during a pending request shows a loading state until the matching result arrives.

Overview inventory, inventory-warning and sales cards link to their respective details. Inventory warnings use the dedicated paged `inventoryWarn` query, and sales links carry the applied overview period. Customer purchase-window columns are always displayed; there is no separate setting to enable them. Missing values indicate unavailable synchronized fields, and the customer page explains the desktop update/connection steps.

The sync status endpoint lists usable projections in `snapshots` and metadata for outdated daily-sales/customer projections in `obsoleteSnapshots`. This makes the shipped desktop synchronizer run its existing full-calibration path once after upgrading, even when local and remote business revisions are equal. Historical mirror reads remain available until that atomic calibration succeeds; status never returns business payloads.

Dashboard query protocol version 2 adds customer order counts and daily, monthly, yearly, and cumulative purchase amounts. The matching desktop query/sync code must run before those extra fields appear in fresh mirrors; older desktop responses fall back to the available mirror, with missing purchase windows shown as a dash. Web/API updates do not silently upgrade the installed desktop application or rewrite business data.

## Seller Console

The seller console is an authorization operations surface, not a public storefront. The first release deliberately has one seller administrator through Cloudflare Access and does not include payments, customer orders, public API keys or role management.

## Public Website

The public website is documented in [`site/README.md`](site/README.md). Staging uses `staging.falleaf.cc.cd`; production uses `falleaf.cc.cd`, while `www.falleaf.cc.cd` redirects to the root domain. The website proxies only sanitized stable-release metadata and redirects downloads back through the existing API/R2 release service. It does not relax API CORS, share the seller console Worker, or create a second installer bucket.

Run `npm.cmd run cloud:site:check` from the repository root before staging deployment. Production website deployment remains manual and requires explicit approval after staging screenshots, security headers and the stable installer path have been verified.

The eight sections are:

- **运营概览**: license, key, device, backup, expiry and client-version signals.
- **卡密管理**: masked keys, 1-100 key batches, reusable license plans and fixed custom expiry windows.
- **客户账号**: account status, bound-key summaries, entitlement adjustments, devices, redemptions and backup summary.
- **设备管理**: paginated device inventory and audited deactivation.
- **云备份**: health inspection, plaintext recovery, one-time restore packages and key rewrapping.
- **版本与客户端**: read-only release and channel inventory; publication remains in the protected release pipeline.
- **操作日志**: searchable audit detail and CSV export.
- **系统状态**: environment, D1 connectivity and public key-version identifiers.

`migrations/0004_seller_console.sql` adds license plans, generation batches, masked key hints and generic audit targets. `migrations/0005_custom_license_expiry.sql` adds an optional absolute expiry timestamp to plans and keys. A fixed-expiry card can be redeemed only before that timestamp; if the customer already has a later temporary entitlement, redeeming it never shortens the existing entitlement. `migrations/0007_backup_integrity.sql` adds quota accounting, persistent cleanup and integrity triggers. Because remote D1 migration parsing can reject its compound triggers, apply remote migrations through the repository-level `cloud:migrate:d1` script instead of splitting the SQL or manually marking the migration.

Generated license plaintext is returned only in the successful batch response. D1 stores the HMAC and a masked tail hint, never the plaintext. The result dialog must be copied or downloaded immediately. The browser-generated `clientRequestId` prevents a retry from creating a second batch; if the response is lost after the server commits, the API returns `LICENSE_BATCH_ALREADY_CREATED` with batch metadata but cannot return the keys again. Operators must disable the affected unused batch and generate a replacement with a new reason instead of retrying blindly.

## Bootstrap

1. Run `npm.cmd run cloud:generate-keys`. The generated file is placed under the gitignored `secrets/` directory.
2. Keep two encrypted offline copies of the platform private keys in separate secure locations.
3. Create one D1 database and two R2 buckets for staging, then repeat for production.
4. Replace every `REPLACE_*` and `example.com` value in `worker/wrangler.jsonc`.
5. Configure every `workerSecrets` value with `wrangler secret put`. `BACKUP_PRIVATE_JWKS_B64` is the versioned old-key keyring; retain old entries until their backups expire or are rewrapped.
6. From the repository root, apply and verify staging migrations with `npm.cmd run cloud:migrate:d1 -- staging`. After staging and CI approval, production requires the explicit `npm.cmd run cloud:migrate:d1 -- production --confirm-production` command.
7. Deploy staging with `npm.cmd run deploy:staging` from `cloud/worker`.
8. Create a Cloudflare Access self-hosted application for `/seller/*`, allow only the developer account, require MFA or passkey, and copy its team domain and AUD into Wrangler variables.
9. Verify registration, card redemption, offline entitlement, backup upload, seller plaintext recovery and update feed before production deployment.

Cloudflare resource identifiers are environment-specific Wrangler configuration; secrets stay outside version control. The default source release configuration keeps cloud enforcement disabled so an undeployed development build cannot lock the local business database.

## Worker Secrets

Required production secrets:

- `PASSWORD_PEPPER`, `RECOVERY_PEPPER`, `AUTH_TOKEN_PEPPER`, `LICENSE_KEY_PEPPER`, `RESTORE_TOKEN_PEPPER`
- `LICENSE_SIGNING_PRIVATE_JWK_B64`, `LICENSE_SIGNING_PUBLIC_JWK_B64`
- `BACKUP_PRIVATE_JWK_B64`, `BACKUP_PRIVATE_JWKS_B64`, `BACKUP_PUBLIC_JWK_B64`
- `RELEASE_PUBLISH_TOKEN`
- `DASHBOARD_PROXY_SECRET`, `DASHBOARD_MFA_KEY`, `CLOUDFLARE_TUNNEL_API_TOKEN`

`SELLER_TEST_TOKEN` is development-only and must not exist in production.

All seller mutations require a fresh Access assertion and an `Origin` exactly matching `ADMIN_ORIGIN`. This is defense in depth in addition to Access. The local test token bypass exists only outside production so automated tests can exercise the same endpoints.

## Release

The `Publish verified Windows NSIS` workflow downloads an accepted NSIS installer and its complete evidence bundle from the supplied Actions run. It validates the release endpoint, required runtimes, current regression and accepted artifact evidence before publishing the installer, blockmap, `latest.yml` and signed metadata internally. Publication requires an accepted evidence run; a version tag alone cannot publish. Stable promotion uses that same verified installer and checksum.

Required GitHub secrets include the public client configuration, release-signing private key, R2/Cloudflare credentials, Worker publish token and, for signed builds, the Windows code-signing certificate (`WINDOWS_CSC_LINK`, `WINDOWS_CSC_KEY_PASSWORD`, `BUSINESS_MANAGER_WINDOWS_PUBLISHER_NAME`). The explicitly approved unsigned transition still requires signed release metadata and an honest `NotSigned` declaration. Publish `internal`, validate the artifact, then promote the identical installer and SHA-512 to `stable` without rebuilding.

## Backup Privacy

Backups are gzip-compressed and encrypted in independent AES-256-GCM chunks. The random data key is wrapped by the platform RSA public key. Only the Worker platform private-key keyring can unwrap it. Seller plaintext downloads, restore-package generation and key rewrapping require Cloudflare Access and a recorded reason; every operation is written to `seller_audit`.

Migration `0014_audit_remediation.sql` tracks reserved chunk bytes and expiring write claims before R2 writes. Repeated identical chunks do not consume additional quota, and failed cleanup retains the occupied quota until physical deletion is confirmed. Remote migration uses the repository script's whole-file transaction and full trigger-definition checks.

Migration `0025_backup_large_restore.sql` is required for the current restore-claim protocol. The original-file technical limit remains 32 GiB, with actual chunk sizes, decompressed bytes, checksums, encryption tags and each account's existing quota still enforced. Increasing the technical limit does not grant additional customer storage.

Local V2 JSON export replays one detached SQLite source to calculate and verify the module and snapshot checksums, then writes the final canonical file directly. It does not retain separate module, data or AI JSON files. V1 normalization keeps its single-pass intermediate-file path. Compact audit storage is expanded back to its established historical backup shape. The final pathname is created atomically; cancellation before publication leaves it absent, while a cleanup failure after publication returns a warning. Source copies and the later verification index still consume disk space and must be included in the complete workflow budget.

Validation indexes keep values above 64 KiB as byte ranges into the private JSON source, with separate raw and canonical SHA-256 digests. Readers hold the source descriptor and validate the referenced bytes; complete import and restore still verify the entire source and every module. These indexes depend on their retained JSON source, while older plain indexes remain self-contained. Local money-review pages use a separate bounded reader and do not claim to have revalidated the whole backup on each page. Small inline values, source copies, journals, verification scratch files, encryption and recovery copies must still be included in the disk budget.

After a replacement, a committed result remains committed even if the worker pool or UI cannot refresh. Desktop, mobile and AI sessions are invalidated; unresolved outcomes pause writes and retain local admission records for reconciliation. Seller restore packages also retain their encrypted `awaiting-local-commit` confirmation record when the outcome is unknown. Confirmation retry consults the existing local maintenance journal and never repeats the download or replacement to guess what happened.

After the verified 0.1.21 stable release, staging and production use restore protocol V3 by default with legacy starts disabled. V3 puts its token in the Authorization header at `/v1/restores/v3/download` and `/v1/restores/v3/complete`; packages declare minimum client 0.1.21. Existing valid legacy claims may complete once but cannot download again or renew. Request logs retain route templates rather than token-bearing paths.

Customer contracts and privacy notices must explicitly state that the seller can decrypt cloud backups for support and recovery. Plaintext databases are streamed to the authorized response and are never written back to D1 or R2.

## Checks

### Sales projection v3 and interface preview

Migration `0013_dashboard_sales_projection.sql` adds the read-only sales period and product-period projections plus resumable upload metadata. The desktop creates a consistent SQLite projection in connection-local temporary tables, releases its read transaction, and uploads bounded chunks through the existing device-signed sync endpoint. Chunks remain invisible until their manifest, checksums and counts are verified; one guarded D1 batch publishes the complete change. Normal updates transmit changed periods and update only changed SKU rows. Account changes invalidate the synchronizer's cache.

Authenticated desktop requests retain their original account and session generation through token renewal, retries and response-body reads. A login, logout or credential-vault change stops stale work with `CLOUD_SESSION_CHANGED`; a delayed refresh cannot replace the active account's credentials. Concurrent renewal within the same session is shared.

Sales projections retain daily data for the current month and preceding 23 months, and monthly aggregates for all history. Annual and lifetime queries use monthly aggregates. Archived partial-day requests require the main computer online; they do not return a fabricated complete zero. Other dashboard modules still use the bounded legacy snapshot and expose truncation metadata. SQLite remains authoritative, and these projections are not a recovery source.

`POST /v1/dashboard/query-batch` accepts bounded named subqueries with independent filters and pagination, an optional overview request, and `knownVersion`. Authentication, license, tenant and MFA checks run before conditional responses. Unchanged data returns status without re-reading the business projections. Scroll anchors do not alter the data version. Automatic checks start at 60 seconds, slow to 120 seconds after three unchanged checks and 300 seconds after six, and pause in hidden/offline pages or while editing. Manual refresh is always available. No business payload is added to the service-worker cache.

Inventory detail uses paged `goodsManage` rows, retaining each product/color/size SKU and its own stock and price; `inventorySituation.summary` remains the overview total. Search suggestions query at most 50 server-side catalog rows and offer up to eight distinct product families, preserving the selected category scope and cancelling stale requests. With desktop query protocols below v4, multiword catalog names and nonempty warning searches fall back to the mirror because the older SQLite query cannot match every supported field. Ordinary unfiltered inventory queries still prefer SQLite. Truncated mirrors remain labelled, and live data timestamps use the query's `generatedAt` rather than the older mirror sync time. These changes require only the API and Dashboard deployment and are compatible with desktop 0.1.20.

Refresh preferences now live in the shared top bar beside the source indicator. Overview period controls share the heading row, list searches share the table toolbar, and desktop tables use the remaining viewport height for scrolling. The security page uses a single vertical flow: account protection and sign-out first, followed by security records. Its layout overrides belong in `dashboard/src/workspace.css`, which loads after `styles.css`. Trend charts recompute coordinates at a fixed height when resized and retain the selected date. The compact Dashboard matrix covers ten pages across eight phone, tablet and desktop sizes in addition to the existing 14-viewport regression.

Validate with `test:cloud-dashboard-sales`, `test:cloud-dashboard-worker-security`, `test:cloud-dashboard-ui`, `test:mobile-workspace`, `test:display` and `test:all`. The sales regression measures D1 row reads/writes for a 3,000-SKU single-row change; the mobile workspace regression exercises checkout, rotation, category filters, master/detail views and restricted roles. The Dashboard UI regression also covers expired stored credentials, access-token renewal, late responses after account changes and the shared refresh/arrears dropdown controls. `preview:interfaces` serves disposable fixtures on localhost for UI acceptance.

For delivery, apply the additive migration and compatible Worker first, then a desktop release containing the v3 source/synchronizer, and finally the Dashboard. Keep the previous installer immutable. Until the new projection is committed, old clients and complete legacy mirrors remain usable and unavailable period filters are explicitly labelled.

```powershell
npm.cmd run test:cloud
npm.cmd run test:cloud-client
npm.cmd run test:cloud-admin
npm.cmd run test:update
npm.cmd run test:site
npm.cmd run cloud:site:check
cd cloud\worker
npm.cmd run types
npm.cmd run check
```

Do not deploy production until Cloudflare Access, custom HTTPS domain, the configured Windows signing policy, offline key custody and a real restore drill have all been verified.

Deploy the schema and Worker to staging first, run the three cloud tests, inspect `/seller/` at desktop and mobile widths, create and revoke a disposable authorization, and perform a restore drill. Promote the same reviewed source to production only after the staging audit log shows the expected plan, batch, account, device and backup events.

The public website follows a separate promotion gate: deploy `cloud/site` to staging, verify the page and stable download state there, then deploy the identical reviewed source to production only after explicit confirmation. Website deployment must not modify the API Worker or its Cloudflare Access policy.
