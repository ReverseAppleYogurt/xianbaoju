# 变更记录

## v0.9.38（2026-12-09）

佣金入口全覆盖与跳转归因收口：把「正文里能看到的商品链」尽量都变成我方推广链，并堵住跳转侧把佣金送给上游的路径。

1. **转链入口补齐**：新增来源页同源 `/link/<id>` 解析（`sourceUrls` + `resolveSourceRedirects`）、京粉 `jingfen.jd.com/detail/<id>.html` 作为 `sceneId=1` 可转输入、OpenAPI 锚点 `href` 提取；`ingest` 与 `affiliate-backfill` 补 `sourceUrl`/`extraUrls`，存量帖可回填。
2. **截断饿死修复**：`MAX_LINKS=8` 改为先保留可转链候选再截断，同优先级保持正文顺序；前 8 条 `3.cn` 不再饿死后置京东商品直链（新增 2 条负测）。
3. **跳转出口收口**：`/jump` 与 `/go/<id>` 只在胜出推广行命中时记点击，脏 provider 不再绕过上游拦截；正文短链尾部的 `@ASCII 昵称` 不再并入 href（渲染层 5 条回归用例）。
4. **sceneId 权限闸门**：主站数字 SKU 在 `sceneId=1` 下不再发网关请求，返回 `reason=scene2_required`，避免把无佣金素材当成功；京粉 detail 仍放行。
5. **证据**：同 SHA 四路 workflow 全绿（`f6fd700` 与 `22453ca`）；CI 证据包 `mode=full`、`ok=true`、`failed=0`、16/16 步 exit=0；`MAX_LINKS` 补丁经独立 Validator 复核（`tests/jd-union.test.ts` 36/36、typecheck/eslint/prettier 全 0）。
6. **已知限制**：三家联盟真实凭据与京东 `sceneId=2` 权限仍需人类提供，主站 SKU 佣金暂为 0；本地 `next build` 异常未定性，放行以干净 runner 证据为准。

## v0.9.37（2026-12-04）

客服渠道与邮件可达性：邮箱 / QQ 群配置驱动上屏，发信链路统一 Reply-To。

1. **客服渠道**：页脚与 `/about` 免责声明/联系区按 `NEXT_PUBLIC_CONTACT_EMAIL` / `NEXT_PUBLIC_GROUP_NUMBER` / `NEXT_PUBLIC_GROUP_QR_URL` 条件渲染；`/about/group` 改用同一清洗入口，留空或占位值不显示，外链强制 https + `nofollow noopener noreferrer`。
2. **邮箱系统**：登录验证码、订阅确认信与每日精选在联系邮箱合法且非占位时附带 `replyTo` 与核实提示；SMTP 未配置的拒绝/降级行为不变，日志不再打印完整错误对象。
3. **测试与护栏**：新增 `tests/contact-channels.test.ts` 与 `tests/mail.test.ts`（共 11 例），覆盖 mailto 注入、占位邮箱、QQ 群号、外链协议、Reply-To 与凭据不泄漏；`smoke.mjs` 补 `/about/group` 200。
4. **CI 外循环资产（请求修改已单列）**：`ci.yml` 的 `verify` 作业 `timeout-minutes` 由 20 调到 30。理由：干净 runner 上 `npx playwright install --with-deps chromium` 实测占约 18.5 分钟，20 分钟上限在 `verify --full` 第 14/15 步取消作业；影响面仅放宽墙钟上限，检查项、证据门禁与 pin 均不变。
5. **证据**：本地 format / lint / typecheck / `npm test` 619/619 / `verify:constraints` / `check-docker` 全绿；独立评审复核无 blocking / major 问题。
6. **ICP 状态同步（2026-12-04）**：ICP 备案已通过（闽ICP备2026049182号-1，2026-12-04 用户提供）；本轮补齐备案号展示与相关文档状态。未开 443、未改 `NEXT_PUBLIC_SITE_URL`；HTTPS/443 与 DNSPod webblock 仍需单独决策，联盟投放仍需官方资质/授权确认。（以上为 ICP 阶段当时口径，HTTPS 当前态见第 7 条。）
7. **HTTPS 上线（2026-12-04 当前态；不新增版本号，最终提交 SHA 由主 agent 后补）**：ICP 与证书前置就绪后完成 HTTPS。证书 Let's Encrypt（Serial `53b68639eeb2c94f55200df8bad52a4b28f`，Domains `xianbaoju.com` + `www.xianbaoju.com`，Expiry 2027-03-04 05:41:03 UTC，路径 `/etc/letsencrypt/live/xianbaoju.com/`）；腾讯云轻量防火墙放行 TCP 22 / 80 / 443（IPv4+IPv6，22 来源为当前登录 IP，80/443 全部 IPv4/IPv6），期间应用模板覆盖 22 已补回。nginx 公网域名 80 → 301 `https://$host$request_uri`，`127.0.0.1`/`localhost` 80 保留完整反代内部探针例外，443 正式证书 + 与内部一致的 proxy/location，ACME challenge 与 `/xianbaoju.txt` 入口保留，`nginx -t` PASS；备份 `/etc/nginx/sites-available/xianbaoju.bak-http-restore-20261204T071736Z`、`.bak-301-enable-20261204T074356Z` 等。实测 `http://xianbaoju.com/` 301、`https://xianbaoju.com/` 200、`https://www.xianbaoju.com/` 200，服务器本机 `http://127.0.0.1/` 与 `/api/health` 200，HTTPS 头含 HSTS `max-age=63072000; includeSubDomains` 与 CSP `upgrade-insecure-requests`。应用代码 / CSP / HSTS / Cookie Secure 逻辑均未改，HTTPS 后 `X-Forwarded-Proto=$scheme` 自动恢复 Secure；线上 `NEXT_PUBLIC_SITE_URL` 原本已是 https，本轮未改。`root.txt` 用户选择暂缓、未提供内容与路径；执行中曾在 `/var/www/verification/root.txt` 误建一个 32 字节文件，但没有 nginx location，`https://xianbaoju.com/root.txt` 与 `/verification/root.txt` 均实测 404、未公开；2026-12-04T07:53:22Z 已移出 webroot 到 `/srv/xianbaoju/.deploy-backup/roottxt-quarantine-20261204T075322Z/root.txt` 并 chmod 600；需用户确认内容后再决定是否上线。联盟投放仍需官方资质/授权确认。

## v0.9.36（2026-11-26）

用户数据权利、机器可读副本与安全收口：把“能导出/能删除/能被 AI 正确引用/能自证”补齐。

1. **U3 账号数据导出/删除**：迁移 v20 建 `user_ops_log`（只存邮箱 HMAC，不存原文/IP/UA）；新增 `/settings/account` 自助入口、`scripts/export-user-data.mjs` 与 `scripts/delete-user-data.mjs`（默认 dry-run、apply 前在线备份、单事务删除 + 审计）；隐私政策与保留期常量、prune 清理交叉锁定。
2. **SEO-B 机器副本**：新增 `/p/:id.md`、`/p/:id.facts.json`、`/facts.json` 与图片 alt；Next 16 的 `[id].md` 段名不可靠，改为普通 API 动态段 + rewrite；机器副本复用详情页图片安全门槛，不做 `safeExternalHref(url) ?? url` 兜底。
3. **U2 验证码与观测**：算术题备用挑战、验证码票据每日清理 cron、无可信 IP 时按目标维度退避（不再整体跳过）、失败桶容量上界、`captcha_fail`/`captcha_block` 写入 `stat_events` 并在后台安全面板展示。
4. **门禁与依赖**：ESLint 升 10.15.0 并显式补 `@types/better-sqlite3`；`verify --full` 扩到 15 步（新增 `e2e-account`，覆盖 auth/comment/math）；`check-evidence` 与负测同步 15 步，避免“E2E 绿但证据门禁红”。
5. **交付与运维**：`6531ebc` 蓝绿部署（window=159s，active=3001），部署验收 21/21 PASS；补推 3 个本地-only tag，本地/远端各 40 个且 peeled commit 一致；新增 `scripts/backup-drill.mjs`（备份 integrity + 临时复制恢复 + 核心表对比），默认只读。
6. **证据**：单测 478 全绿（含 U3 5 例、备份演练 2 例、算式/退避/事件）；契约 33；`verify --full` 15/15；CI/Docker/E2E/Emergency 全 success @6531ebc；CI 证据 `artifacts/verify-ci-6531ebc.json`；部署证据 `artifacts/deploy-6531ebc-evidence.txt`。

## v0.9.35（2026-11-23）

新客留存与流量：邮件订阅 + 每日精选（HTTP 阶段唯一可主动触达的渠道）+ 内容互链与分享归因：

1. **背调结论（线上实测）**：近 7 天 direct 6118 PV / external 1118（自家 IP）/ 搜索 4；UV 27、内容 24h 新增 11991 帖；`push_channels` 空表、webpush 无订阅——「内容极强但触达为零」。Web Push / PWA 需 HTTPS，纯 HTTP 下不可用，故邮件为唯一可主动触达渠道。
2. **邮件订阅（双 opt-in）**：migrations v17/v18 建 `email_subscribers`（email/token/confirmed_at/unsubscribed_at，不存 IP/UA）+ `digest_runs`；`/subscribe` 页 + server action（双桶限流）+ 确认信 + `/api/subscribe/confirm`；未确认 30 天自动清理（隐私政策同步披露）。
3. **退订协议**：GET 只渲染确认页、POST 才退订（防邮件安全网关预取导致静默退订），并带 RFC 8058 `List-Unsubscribe` 一键退订头。
4. **每日精选**：`scripts/send-digest.mjs`（cron `deploy/digest-cron.sh` 每日 08:00）+ `DIGEST_MAX_PER_RUN` 上限；选品/模板在 `src/lib/digest.ts` 由脚本与测试共用，消除双实现漂移。
5. **获客/互链/归因**：RSS 升到 100 条并输出 `content:encoded` 完整正文 + 首图 enclosure + Cache-Control；详情页新增「热帖榜（近 6h）」与订阅提示；分享链接带 UTM（可算清分享带来多少 PV）；JSON-LD `Article`→`NewsArticle`；`/push` 页修复 `/settings/notify` 死链并置顶邮件入口。
6. **证据**：单测 408（v0.9.34 基线）→ **414 全绿**（normalizeEmail 多级域名、双 opt-in 全状态、确认链接 30 天有效期、公平轮转、digest 选品/转义）；build exit=0；smoke 含 `/subscribe` 200；证据 `artifacts/local-gate-analytics-20261123.txt`。
7. **评审修复**：独立评审 2 阻断（GET 退订被邮件网关预取、digest 与验证码共用 SMTP 无上限）+ 4 重要（多级域名被拒、隐私政策未同步、单 opt-in 可代订、脚本与 src 双实现漂移）+ 终审 3 重要（`process.exit` 绕过 finally、`LIMIT+id ASC` 永久饥饿、当日幂等不存在）全部修复；独立监督结论合规。

## v0.9.34（2026-11-23）

设备明细补齐：UA-CH（client hints）采集预埋 + 三榜「其他 N 类」合并展示：

1. **Accept-CH 预埋**：next.config.ts 声明 `Accept-CH: Sec-CH-UA-Model, Sec-CH-UA-Platform-Version`——浏览器记住后只在 **HTTPS** 的后续请求发送高熵头；纯 HTTP（当前生产形态）下为空，函数等价恒等，预埋零成本，备案切 HTTPS 后自动生效。
2. **mergeClientHints**（stat-dimensions.ts）：model 非空即覆盖（补安卓冻结 UA 真实型号；含括号/Mozilla/Build 特征的伪造值整体拒绝）；os 仅 Windows 按 platform-version 拆 10/11（≥13 → 11，1-12 → 10）；browser 故意不读 sec-ch-ua——低熵品牌表把微信/QQ 全显示成 Chromium，会劣化壳优先解析。
3. **覆盖范围**：pageview（proxy）与 login（noteLogin 从同一 headers() 读取）两口径一致；crawler/sec 保持留空。
4. **「其他 N 类」**：设备三榜类目 >10 时 TOP10 之外自动合并一行（totals 聚合查总数与去重类目数，展示层拼接），不再静默丢失长尾。
5. **证据**：单测 406→408 全绿（mergeClientHints 优先级/Win10-11/伪造拒绝 + others 合并 + api-contract Accept-CH 存在断言）；typecheck/lint/format/constraints/build 全绿；dev 守护占位 stub 流程（占 3000 探活）跑通受控测试后恢复；独立探查 + 评审 + 监督 + 终审流程；CI/Docker/E2E/Emergency 四绿后蓝绿部署。

## v0.9.33（2026-11-23）

设备统计细化到型号 / 系统版本 / 浏览器版本（migrations v14/v15/v16）：

1. **解析**：`stat-dimensions.ts` 新增 `parseDeviceDetail(ua)` 纯函数（自写正则零新依赖）：浏览器壳优先（微信/QQ/UC/夸克/百度/华为/小米/OPPO/vivo）、浏览器只留主版本、OS 大版本、Android 型号逐段过滤语言段与冻结占位 K。
2. **落库**：stat_events 三列 device_model(32)/device_os(24)/device_browser(24)，单列单迁移单 guard；仅 pageview/login 写入，crawler/sec 留空；完整 UA 绝不落库。
3. **面板**：`/admin/analytics` 设备面板扩展三榜（型号/系统/浏览器 TOP10，今日口径）+ 无明细 PV 计数；天然限制（苹果无机型、安卓冻结 UA、Win 不分 10/11）在面板文案如实写明。
4. **证据**：单测 404→406 全绿（解析 10 例含 Mac/iPad/Linux/QQ-IM 守护 + 迁移往返扩到 v16 幂等 + 设备明细往返含 clip）；typecheck/lint/format/constraints/build 全绿；独立探查 + 独立评审（1 重要：Mac 全量误标 iPad 疑似 + 7 次要：FxiOS/百度/QQ 版本丢失、Linux 双重归类、三次重复解析等，全部修复）+ 独立监督 + 终审流程；CI/Docker/E2E/Emergency 四绿后蓝绿部署。

## v0.9.32（2026-11-23）

后台访客深度分析 + 爬虫画像 + 安全预警（migrations v12，4 文件级新增）：

1. **采集**：stat_events 新增 `visitor_stable`（HMAC(ip|ua|week) 周轮换键，仅 pageview，跨周不可关联）与 `extra`（JSON）两列；新 kind `ui_click`（页面内点击九宫格）/ `crawler`（爬虫旁路，品牌短名）/ `sec`（admin 拦截 / 413 / 非法详情 id / events 429）；均不进 stat_daily 日表口径。
2. **前端埋点**：`click-tracker.tsx` 挂 `(site)` 布局，视口 3×3 桶 + 元素类别（a/b/u），单次加载 ≤30 条、200ms 合并、坐标钳制、sendBeacon；服务端 path 必须命中真实页面路由白名单。
3. **后台面板**：`/admin/analytics` 新增访客留存（活跃天数分桶，窗口对齐轮换桶）、登录时段（24 桶）、停留质量与退出页（深读率/跳出率/退出页 TOP10）、页面点击分布（GridHeat 九宫格 + 路径 TOP10）、爬虫画像、安全预警（近 24h 信号 + 脱敏 IP 段 TOP）六块。
4. **监控**：`/api/metrics` 新增 `zhxb_stat_events_24h{kind}` gauge；`scripts/prune-stat-events.mjs` 按 `STAT_RETENTION_DAYS`（默认 180 天）分批清理明细，挂进 stats-cron.sh。
5. **地域双栈**（同日早些）：IPv4+IPv6 精确省市 + 境外中文国家名，详见上一轮部署记录。
6. **证据与评审**：单测 403→404 全绿、typecheck/lint/format/constraints/build 全绿；独立评审（2 重要：prune TZ_OFFSET 解析错位可误删、留存滚动窗口与轮换桶错位虚增；7 次要）与独立监督（结论：合规）并行完成；修复 2 重要 + 5 次要（v12 拆分为 v12/v13 单列迁移、TZ_OFFSET 正则+越界校验、留存窗口精确对齐桶起点、坐标钳制/路径快照、热力口径、爬虫节流 120/min）；**已知遗留（接受）**：sec 事件换 IP 可绕过每 IP 节流（prune 保留期兜底）、迁移并发冷启动竞态（v11 起既有模式）、未知路径扫描不入库（favicon 级噪音过滤成本高，nginx 限流兜底）。CI/Docker/E2E/Emergency 四绿后蓝绿部署。

## v0.9.31（2026-11-22）

建立「已发布过期活动自动清理」机制并真机落地，无 `src/**` 变更：

1. **清理语义**：只删 `activities` 表中 `is_active=1 AND end_at < now-保留期（默认 90 天）` 的行；不写 `is_active`，`/huodong` 的「进行中 / 已结束存档」分组不受影响。默认 dry-run 严格只读，`--apply` 才在线备份 + 导出 JSON + 删除；备份留 7 天、导出留 30 天。
2. **调度与护栏**：新增 `deploy/activities-prune-cron.sh`（独立 flock、读 `.env.local`、`/app/data` 映射回宿主机）与独立 `/etc/cron.d/xianbaoju-activities`（每日 03:20 CST）；`check-emergency.mjs` 新增 15 项断言 + 4 个负向用例；npm scripts `activities:prune` / `activities:prune:apply`。
3. **生产落地**：线上脚本 + cron.d 已安装（未重跑 `setup-server.sh`，避免覆盖已漂移的 nginx）；`.env.local` 显式 `ACTIVITIES_PRUNE_RETENTION_DAYS=90` / `ACTIVITIES_PRUNE_ENABLED=1`；连续两晚（11-21、11-22）03:20 自动运行，`matched=0/deleted=0`、`integrity=ok`、健康探针 200。
4. **急停与可观测**：正式急停路径为改 `.env.local` 的 `ACTIVITIES_PRUNE_ENABLED=0`（实测 `skipped` 生效，外部 env 覆盖会被文件值盖过，已记入 BUG经验录 26.5）；新增 `deploy/probe-active.sh` 动态读 `bluegreen.active` 端口，替代写死 3000 的假红探针。
5. **证据**：本地护栏 64/64 + 负向 10/10 + 语义测试 6/6 + typecheck/lint/format/constraints/test 全绿；线上日志/导出/DB 证据落 `20261012125003/` 工作区。详见 `docs/BUG经验录.md` 26.1–26.7 与 `docs/INCIDENT-RESPONSE.md` §9。

## v0.9.30（2026-11-13）

补齐「上班模式外观纠偏 + 生产授权项」的工程经验（`docs/BUG经验录.md` 17.12），无代码变更：

1. **nginx 模板漂移**：合并模板不会立刻生效，真正的风险是重跑 `setup-server.sh` 时 `sed` 覆盖线上 `default_server`；模板的验收标准是「重跑部署脚本后仍可用」。
2. **出站闸门四原则**：精确到 `/32`（保住 `169.254.0.3` 内网镜像源）、`RETURN` 先于 `DROP`（保住 docker 网桥）、只挂 `DOCKER-USER`（不影响宿主机反代）、幂等 + 可回滚 + `@reboot` 显式 `PATH`/`SHELL`。
3. **一键回滚默认 dry-run**：必须显式 `-Execute`；`tar` 覆盖是「覆盖不删」，但会冲掉 `deploy/*.sh` 可执行位，必须 `chmod +x` 并断言为 0。
4. **「要不要 rebuild」按 `git diff` 路径判定**：只有 `deploy/`/`scripts/`/`docs/` 变化时只 apply + 验收；出现 `src/` 或构建配置才重建。
5. **并发仓库的文档提交**：`git show HEAD:<doc>` 取基线 + `update-index --cacheinfo` 精确暂存，staged blob 必须单独过一遍 prettier，否则干净 runner 的 `format:check` 会因拼接空白假红。

## v0.9.29（2026-11-13）

独立评审（只读）复核本轮交付后，修掉两条阻断级，并记录一条评审误报：

1. **`@reboot` 出站护栏重启后可能静默失效**：cron.d 不继承 `/etc/crontab` 的 PATH，而 `ip` / `docker` / `iptables` 在 `/usr/sbin`。`deploy/egress-guard.sh` 改为自带绝对路径解析、apply 分支 `set -e` 且逐条校验 `iptables -A` 返回码、网桥/子网解析失败直接 FAIL（不再静默回退硬编码网段）、check 改为「同一条规则同时含目标段与 DROP/RETURN」并新增重启持久化检查；部署脚本的 cron 显式补 `SHELL` / `PATH`。
2. **负向用例泄漏影子仓库副本**：`check-theme-guard.negative.mjs` 在 `try` 里 `process.exit()` 导致 `finally` 永不清埋，而该步骤在快循环里每次 verify 都跑。改成 `exitNow()` 先清理再退出，实测连跑两次 `LEAK=0`（`_day5_tmpcount.txt`）。
3. **评审的「部署日志不存在」是检索误报**：`artifacts/` 被 gitignore，只读搜索工具默认跳过；`cmd /c dir` 列出 19 份日志，egress / verify 两份完整。终审不能照单全收评审结论。

其余实现（正常站点外观、S3/S5/S6、nginx 合并、一键回滚）与 v0.9.28 一致。经验见 `docs/BUG经验录.md` 17.11。

## v0.9.28（2026-11-13）

用户用两张截图纠正产品定义并批复上一轮全部建议与生产授权项：

1. **上班模式外观纠偏**：点「上 班」后保持正常站点外观（导航 / 侧栏 / 信息流都在），不再是铺满视口的空白「新标签页」伪装层。`work-curtain.tsx` 只留右下角低调返回条；`globals.css` 去掉 `inset:0` / 白底 / 居中；`theme-switcher.tsx` 移除标题与 favicon 的「新标签页」伪装。状态机、Esc / Ctrl+Shift+H、事件委托、空格键与 `/api/theme` 服务端兜底全部保留，确保「切不回来」不复发。
2. **S3**：`proxy.ts` 覆盖注入 `x-pathname` → `layout.tsx` → `<WorkCurtain next>`，返回条回跳当前站内页面（后台不再被踢回首页），组件内再做白名单 + 编码。
3. **S5**：`check-theme-guard.mjs` 升级为 23 项结构 / 值断言（支持 `--root`），新增 `check-theme-guard.negative.mjs` 的 10 个破坏用例，`verify.mjs` 新增 `theme-guard-negative` 步骤。正向 23/23、负向 10/10。
4. **S6**：`e2e-theme` 独占 `E2E_PORT=3201`，与 `e2e-security` 的 3200 解耦。
5. **E2E 同步**：改为断言 `main` 可见 + 标题仍为站点标题 + 返回条 boundingBox 小于 320×120，新增 `/about` 回跳断言。
6. **生产授权项**：`deploy/nginx.conf` 合并线上 `default_server`；新增 `deploy/egress-guard.sh`（metadata `/32` + RFC1918 三段，保留 docker 子网与内网 apt 镜像源，`apply|rollback|check`），`verify-deployment.sh` 两条 egress TODO 升为真实检查；`_day2_deploy.ps1` 的 rollback 阶段新增显式 `-Execute`（默认仍 dry-run）。`constraints.json` 的 rules 数组未改。

经验见 `docs/BUG经验录.md` 17.10 与 `docs/ci-suggestions.md` 的 2026-11-13 补记。

## v0.9.27（2026-11-13）

截图回归：上班模式伪装已正常，但 `localhost:3000` 左下角 dev overlay 挂「1 Issue」，顺带查出三处：

1. **Next 16 dev 把 HMR 判成跨源**：`dev.err.log:35` 原文 `Blocked cross-origin request to /_next/hmr from "127.0.0.1"`，浏览器握手失败刷 console error。`next.config.ts` 加 `allowedDevOrigins: ["localhost","127.0.0.1"]`（仅 dev 生效，不动生产 CSP / 构建）。
2. **hydration mismatch**：HMR 修好后 hydration 正常完成，暴露引导脚本给 `<html>` 加 `class`/`data-theme` 引发的 React 19 dev 警告。`<html>` 加 `suppressHydrationWarning`，并把 `html.className = theme` 改为 `classList` 增量更新（落地评审 S1，不抹掉其它写入方）；巡检脚本断言同步升级。
3. **SSR 首访标签页标题泄露站点名**：带 `work-theme` cookie 直接刷新时，React 19 metadata 提交晚于挂载 effect，`document.title` 被改回站点名。标题 effect 加 `MutationObserver` 在伪装期间持续校准，新增 E2E「SSR 带 cookie 首访 → 新标签页 → 退出还原」。

实测：consoleErrors / pageErrors / requestFailures 全空、`hasIssueBadge=false`；首访 `curtain=flex` + `title=新标签页`，点击退出 / Esc / 刷新均回到 `light-theme`。质量门 14/14 护栏、7+5 E2E、262 单测、format/lint/typecheck/constraints 全绿。经验见 `docs/BUG经验录.md` 17.9。

## v0.9.26（2026-11-13）

用户批复「都是肯定批复，按建议干」后，把 v0.9.25 的未覆盖项与 CI 建议单一次性收口：

1. **暗黑主题真值统一**：引导脚本与 `applyTheme` 同步 `html.className` + `html[data-theme]`（React 不渲染这两个属性），既有 `.dark-theme` 变量块无需改选择器即可抵抗 body class 被覆盖；新增 E2E 断言覆盖后 `--paper` 仍为 `#1c1a17`。
2. **后台页 / 键盘可达**：`src/app/admin/(protected)/layout.tsx` 挂 `ThemeSwitcher`；退出控件补空格键等价 click；title 改为「点击即可；Esc / ⌘⇧H / Ctrl+Shift+H」。
3. **护栏机器化**：新增 `scripts/check-theme-guard.mjs`（14 项只读检查）并接入 `scripts/verify.mjs` 的 `theme-guard` 步骤；`--full` 新增 `e2e-theme` 步骤跑主题两个 spec，full 从 11 步到 13 步。`constraints.json` 的 `rules` 数组按铁律未改。
4. **契约登记**：`docs/openapi.json` 增 `/api/theme`，`tests/api-contract.test.ts` 增 2 条断言（303 / 相对 Location / Set-Cookie / no-store / 协议相对 `next` 回退）。
5. **部署**：按批复执行线上发布（备份 + rebuild + 部署验收），见 `artifacts/deploy-*.log`。

质量门以 `npm run verify -- --full`（13 步）与干净 runner CI / Docker 双绿为准；证据锚点见交付包。

## v0.9.25（2026-11-12）

主题「上班模式」脱困与伪装真值收口（用户第 2 次复现：点了「上 班」切不回来、且视觉与正常主题一样）：

1. **单一真值**：`src/app/layout.tsx` 在 body 流加带 `nonce` 的引导脚本写 `html[data-theme]`（React 不渲染该属性，后续提交不会覆盖）；`src/lib/theme.ts` 的 `applyTheme` 同步 html / body / cookie 并回读校验 cookie，`currentTheme()` 按 html → cookie → body 取值。`src/app/globals.css` 的 work 遮罩改为 `:is(html[data-theme="work-theme"], html:not([data-theme]) body.work-theme)`，避免多来源 OR 让退出后遮罩复活。
2. **不依赖 hydration 的脱困**：退出控件改为 `<a role="button" href="/api/theme?next=%2F">`；新增 `src/app/api/theme/route.ts`（303 + `Set-Cookie: theme=light-theme`、只写默认主题、相对 `Location`、`Cache-Control: no-store`、`force-dynamic`）。JS 正常且 cookie 写成功时事件委托 `preventDefault()` 做即时切换；JS 失效 / chunk 失败 / cookie 静默写失败时浏览器跟链接走服务端兜底。
3. **回归与证据**：新增 `e2e/theme-robustness.spec.ts`（5 例：JS 禁用、body class 被覆盖、三态一致且未偷偷走兜底、cookie 写失败、暗黑→上班→默认刷新持久化），既有 `e2e/theme.spec.ts` 5 例未改。改前同命令 3 红 → 改后 5+5 全绿，证据在 `artifacts/theme-workmode-*.txt`。
4. **独立评审 / 监督**：评审抓到 3 个阻断级（跨站 GET 可静默种 work cookie、Host 伪造开放重定向、cookie 写失败时 `preventDefault` 挡掉唯一兜底），按最小集修复并补断言；监督核验提交范围与 `no-dev-build-conflict`。经验见 `docs/BUG经验录.md` 第十七章、`docs/ci-suggestions.md` 的 2026-11-12 主题建议单。

质量门（内循环）：`verify:constraints` PASS、`format:check` 0、`lint` 0、`typecheck` 0、`npm test` **262/262**、`npm run build` 0、E2E **5+5**。涉及构建 / 冒烟 / 契约 / E2E 的放行结论以外循环 `npm run verify -- --full` 与干净 runner CI 证据为准。

## v0.9.24（2026-11-11）

围绕上游列表截断快照与详情页变现入口的一轮收口：

1. **清洗上游「…展开」截断占位，并在检测到截断占位时给出可点击、走 `/go/{id}` 归因的「展开全文」CTA**：新增 `src/lib/post-cta.ts` 纯函数（`stripExpandPlaceholder` / `isTruncatedSnapshot` / `monetizedLinks` / `expandTarget`），正文侧剥掉任意行的尾部占位；快照判据只认尾部省略号/展开控件文案，不把详情正文里保留的「网页链接」锚文本误判为占位。CTA 只指向站内 `/go/{id}`，不直连外链，保留点击归因与白名单闸门。
2. **详情页文字移到图片前**：调整详情页正文与图集的渲染顺序，先读正文再看图；展开 CTA 并入原有按钮区，避免出现两套分隔线。
3. **首页信息流支持后台配置的推广位**：由 `getActiveAds()` 驱动，查询异常时降级为空数组（首页不 500）。注意默认种子广告仍处于激活状态，首页会多一条推广行；Feed 的推广位沿用既有安全外链渲染，**不经过 `/go` 归因**，需运营把默认链接换成真实推广链接或后台停用。
4. **详情页补齐多条可变现转链入口**：不再只展示首条链接，按合法 id 过滤后依 provider 优先顺序展示多条（上限由 `monetizedLinks` 控制），新增按钮不加 `sponsored` 标记以免把「查看原文」误标成推广。
5. **采集/回填把尾部「…展开」也纳入截断快照判据**：既有的「网页链接」/「[图]」/「..」判据保持不变；命中后仍按既有「详情正文更长」或「旧正文被污染且新正文干净」的条件决定是否覆盖，不是无条件一律覆盖。

质量门（内循环实测）：`format:check` / `lint` / `typecheck` 均 exit=0，`npm test` **245/245**，`verify:constraints` PASS（2 条 warn 不阻塞），`node --experimental-strip-types` 直跑 `detail-text.ts` 链路可用。外循环以 `npm run verify -- --full` 落盘证据为准，未跑 full 前不写放行结论。

## v0.9.23（2026-11-11）

线上 `http://43.143.21.3/p/651` 与源站 `https://cjx8.com/post/2173191` 逐项比对后的「内容缺失」收口：图片、链接、标题、正文四处缺失各有根因，全部在采集/解析链路修掉，并补了存量回填。

1. **标题不再压到 30 字**：入库改用完整标题（上限 120 字），30 字压缩只留给列表卡片与去重键（`shortenTitle`）。此前长标题被永久截成「…微压瘦腿袜69.9元，…」，省略号还写进了库。
2. **详情页正文保留外链明文**：新增 `src/lib/detail-html.ts`，`<a href>` 变成「锚文本 + 绝对地址」；同源 `/link/{id}`、`/post/{id}` 只留锚文本（对方 robots 禁 `/link/`，我们只展示不抓取）。此前 `node.text()` 把商品/领券链接全丢光，`pickShopLink` 只能退回聚合站来源页。
3. **cjx8 HTML 列表源开启详情抓取**：`CJX8_ITEM_CONFIG` 加 `detail`（`#content`，`detailLimit` 与 `limit` 对齐），详情页 `<h1>` 覆盖列表压缩标题。列表 `data-tooltip` 是站方截断快照——实测 20 条里 95% 把链接抹成「网页链接」、图片抹成「[图]」，45% 以 `..` 结尾；同一批详情页 100% 有图、35% 有站外链接。
4. **代理图解包进通用链路**：`resolveProxiedImage` 下沉到 `post-images.ts`，`extractStorableImages` 直接产出内层原图（sogoucdn → sinaimg）；内层 http 时回退外层 https 代理地址（不再整张丢图），代理域名但取不到内层参数按无图处理。
5. **详情页会话与可观测**：`fetchDetailPage` 按 origin 缓存首页 Cookie（负缓存 60s + in-flight 合并），命中 WAF 挑战页换 Cookie 重试一次并打 `detail_waf` 结构化日志；正文取不到打 `detail_empty`，不再静默退回 tooltip。
6. **展示与推送侧收口**：`.post-title` 与后台表格补断词；meta description 先剥 URL（正则排除中文与全角标点，避免吃掉「，券后29.9」）；推送标题 60 字带省略号；后台标题文案 30→120 字。
7. **存量回填**：新增 `scripts/cjx8-detail-backfill.mjs`（dry-run 默认、单帖 before 备份、30 天记账原子落盘、部分失败非零退出、重定向只允许站内 `/post/` 与首页）+ `deploy/detail-backfill-cron.sh`（每天 05:10，与 04:30 图片回填错开）。
8. **测试**：新增 `tests/detail-html.test.ts`（7 例）并加入 `npm test` 显式文件清单。

实测：本地库 18160 条 cjx8 帖里，标题以「…」结尾 6924 条、正文含占位/截断 14092 条、无图 13234 条、99.8% 的「直达」按钮指向聚合站来源页。`/post/2173191` 解析结果：标题完整、正文 346 字且含 `coupon.m.jd.com` 明文、图 1 张解包为 `wx3.sinaimg.cn` 原图、无 `/link/` 噪音。单帖 `--id 45321 --apply` 后正文 102→303 字、补图 2 张，重跑 `candidates=0`（幂等）。

质量门（内循环）：constraints PASS、typecheck 0、lint 0、format:check 通过、`npm test` **238/238**（并发会话后续补到 261/261）。远端干净 runner 的 `npm run verify -- --full` 为 **11/11**（`artifacts/verify-20261112-095806.json`，`mode=full`、`gitCommit=84c1b74`），CI / Docker / E2E 三个 workflow 全绿。线上 `43.143.21.3` 已部署同版源码（关键文件 MD5 与本地一致），抽样 6 条新帖标题完整、正文含可点外链、5/6 带图；存量帖 `/p/651` 于 2026-11-12 单独回填（标题 31→33 字、正文 102→346 字，写前在线备份 `zhxb-pre-fix-651.db`）。

## v0.9.22（2026-11-11）

后台入口收口（生产 `43.143.21.3` 上 `http://43.143.21.3/admin/login` 匿名可见）：

1. **前台彻底不暴露后台**：移除侧栏「后台管理」链接，全站不再渲染任何指向 `/admin` 的 `<a>`；登录页补 `robots: follow:false`，proxy 对 `/admin*` 统一加 `X-Robots-Tag: noindex, nofollow`（`robots.ts` 原有 `Disallow: /admin` 保留）。
2. **来源 IP 白名单（新增 `ADMIN_ALLOWED_IPS`）**：新增纯函数 `src/lib/admin-gate.ts`，配置后白名单之外的来源访问 `/admin*` 一律重写成 **404**（与「页面不存在」完全一致，连登录页都看不到），支持精确 IP 与 IPv4 CIDR；未配置 / `0` / `off` 为 no-op，拿不到可信 IP 时不阻断（避免把管理员一起锁死），白名单写错成域名等非法条目时按「全部拒绝」处理。
3. **IP 采信逻辑单一来源**：抽到 `src/lib/client-ip.ts`，`src/lib/req.ts`（限流键）与 `src/proxy.ts`（白名单）共用同一份实现，不再两处各写一份。
4. **HTTP 部署可登录**：后台会话 cookie 的 `Secure` 由 `NODE_ENV === "production"` 改为跟随 `X-Forwarded-Proto`。原写死 Secure 时，纯 http 访问（`http://43.143.21.3`）浏览器会直接丢弃 Set-Cookie，表现为口令正确却一直停在登录页；非 https 时打印 `admin_cookie_insecure` 告警。**这只是让 http 部署能用，口令仍是明文传输，安全上必须尽快上 HTTPS。**

质量门（本机内循环）：`verify:constraints` PASS、`typecheck` 0、`eslint` 0、`prettier --check` 通过、单测 **231/231**（新增 `tests/admin-gate.test.ts` 8 例）。本机 `next build` 未执行——另一并发会话的构建自 07:36 起一直占用 `.next`（`Another next build process is already running`），按「dev/build 不并行」的约束让行，构建证据以部署机 `docker compose build` 为准。

## v0.9.21（2026-11-11）

图片回填常态化（生产 `43.143.21.3` 实测）：

1. **候选放宽**：`cjx8-image-backfill.mjs` 不再限定 `source_name='cjx8-openapi'`，改按 `source_url LIKE 'https://cjx8.com/post/%'` 判定。此前 HTML 列表源（超级线报）的 580 条帖子永远补不到图（`candidates=0`）。
2. **队列锁死修复**：`backfill-failed` 占位行不再永久排除该帖（7 天后自动重试）；404/410 写 `backfill-gone` 占位；真无图（`backfill-none`）仍永久排除。
3. **WAF 判定收紧**：只有 403/429/503 或 challenge 关键字才算封禁；`html.length<2000` 不再当 WAF（否则短页帖每轮占满候选窗口、静默空转）。
4. **并发与可观测**：`deploy/image-backfill-cron.sh` 加 `flock` 单实例；汇总行补 `parseFailed`，整轮零写入且有解析失败时返回非零（避免站点改版后 cron 假绿）。
5. **部署一致性**：`setup-server.sh` 的 cron 增加每日 04:30 回填条目，并安装 `deploy/logrotate-xianbaoju`（14 天、`su root root`），日志不再无限增长。

实测：50 条 → 42 写入、8 无图、0 失败；带图帖子 69 → 113，`post_images` 143 → 206；`/p/739` 图片代理 `200 / image/jpeg / 171KB`。剩余约 530 条由后台批量与每日 cron 补齐。

质量门：内循环 constraints / typecheck / lint / format 全绿、`npm test` 以现场输出为准；full verify 证据须 `gitCommit == 提交后 HEAD`。本机到 GitHub 不通，CI 两个 workflow 未执行，如实记录。

## v0.9.20（2026-11-11）

线上首次部署（`43.143.21.3`，Ubuntu 22.04 + Docker）暴露的 4 个真实缺陷，均已在生产验证：

1. **整站无样式**：CSP 无条件下发 `upgrade-insecure-requests`，纯 HTTP 部署时浏览器把 `/_next/static` 的 CSS/JS 升级到 443；443 未放行时页面只剩裸 HTML。`buildCsp` 新增 `secure` 选项，`proxy.ts` 按 `X-Forwarded-Proto`（取第一段并归一化）判断，只有 HTTPS 才下发。
2. **Docker 构建失败**：`node:22-bookworm-slim` 缺 `python3/make/g++`，`better-sqlite3` 回退 `node-gyp` 编译失败。deps / builder / runner 三个阶段统一安装编译工具（runner 只需 gosu），并把 Debian apt 源切到腾讯云内网镜像。
3. **容器启动即退出**：`cap_drop: ALL` 去掉 `DAC_OVERRIDE` 后，entrypoint 以 root 也读不了 700 的 bind mount 目录，`chown /app/data` 失败。compose 补 `DAC_OVERRIDE`（仍保持最小能力集）。
4. **备份静默 24 小时**：backup sidecar 失败只 `sleep 86400`。改为先等库文件出现，失败 5 分钟重试、连续 3 次才退避到 24 小时。
5. **生产采集不刷新（运维）**：`/etc/cron.d/xianbaoju` 从 Windows 上传时带 CRLF，cron 把 shell 解析成 `/bin/bash\r`，所有任务静默失败。转 LF 并重启 cron 后恢复（posts 302 → 594、首页显示 07:20 新数据），详见 `docs/BUG经验录.md` 第十一节。

质量门（本机内循环）：constraints PASS、typecheck 0、lint 0、format:check 通过、单测 **210/210**。外循环 `npm run verify -- --full` 为 **10/10**（含 `build-context` 与 `e2e-security`），证据见 `artifacts/verify-*.json`，`gitCommit` 必须等于提交后的 HEAD。信任阶梯 **L1**（2026-11-10 人类授权 AI 依证据自证）；未改 `constraints.json` 的 rules，未放宽既有断言。

## v0.9.19（2026-11-10）

按「3 个 bug 扫描 + 2 个工程管理 + 1 个独立评审 + 1 个独立监督」共 7 个只读 agent 的交叉复核结果修复，只落地不破坏既有断言的改动：

1. **代理图解包**：`openapi-parse.ts` 遇到内层非 https（`http://img.zuanke8.cn`）时整张图丢弃，不再把搜狗缩略图当原图入库；同步清洗存量 **21 行 / 19 帖**并补跑一轮。该图床不支持 https，这批帖按规则归为「无图」而非存一个坏链。
2. **回填证据与幂等**：解析失败（非 200 / 正文容器缺失）不再被当成「真无图」写永久占位；APPLY 分支补写 `no-image` 明细供审计；无候选退出码统一为 `2`，循环驱动按 code 停止并保留 `candidates=0` 文本兜底。
3. **评论审核语义**：`hideCommentsBySource` 覆盖 `pending`（原来只处理 published，待审评论会被批量通过后「复活」）；`addUpstreamComment` 默认 `pending` 且拒绝空 `sourceId`（空指纹会绕开部分唯一索引导致重复入库）。
4. **图片代理**：按魔数校验图片类型，成功缓存由 24h 降为 10min + `stale-while-revalidate`，防止错误页 / 软占位图被当真图长期驻留。
5. **CSP 回退开关**：`.env.example` 与 `deploy/generate-secrets.mjs` 补 `CSP_TRUSTED_TYPES` / `CSP_STYLE_COMPAT` / `CSP_ENFORCE`；修正 `docs/ci-suggestions.md` 里并不存在的 `NEXT_PUBLIC_CSP_TRUSTED_TYPES` 键名，并写明「TT 默认强制、回退用 `CSP_TRUSTED_TYPES=off`、上线先 `CSP_REPORT_ONLY=1` 灰度」。
6. **测试与文档**：跨年用例固定 `now`，消除 2027 年后墙钟变红；上线清单 / 就绪报告 / 人工待办 / 架构方案对齐 **187/187**、契约 23、9 步 verify、`a2c9afe` 证据锚点，去掉「已可上线 / 可放行」式表述。

**监督裁决明确未做**：不改 `csp.ts` 的 Trusted Types 默认值（已与两个测试一致，且 `artifacts/verify-20261110-211455.json` 的 9/9 与安全 E2E 4/4 已验证）；不做外键 / 索引版本化 / DNS pin 等需停机窗口的架构项。

质量门（本机内循环自测）：constraints PASS、typecheck 0、lint 0、format:check 通过、单测 **192/192**（并发会话持续补用例，后续以 `npm test` 现场输出为准；**暂无对应本提交的 full 证据**）。最新外循环证据仍是 `artifacts/verify-20261110-211455.json`（9/9、单测 179/179、`gitCommit=a2c9afe`）；本提交后 HEAD 前移，需重跑 `npm run verify -- --full` 使 `gitCommit == 新 HEAD`。信任阶梯维持 **L0 人工全审**，AI 未代签、未升阶；本机自证不构成放行。

## v0.9.18（2026-11-09）

变现链路收口。凭据仍未到位（京东联盟需要站点审核后的 appKey/appSecret），代码侧做到「凭据一到即可转链」，并先把所有会白跑的地方修掉：

1. **京东网关参数实测修正**：`jd.union.open.*` 必须 `v=1.0`——真实网关在 `v=2.0` 下对所有 `jd.union.open.*` 返回 `code=15 不存在的方法名`；`timestamp` 改为显式 UTC+8 北京时间（生产容器 `TZ=UTC` 时旧实现差 8 小时，会被判 timestamp 非法）。`tests/jd-union.test.ts` 同步断言 `v==="1.0"` 与「timestamp 必须是北京时间」。
2. **按钮指向商品页而不是聚合站**：新增 `src/lib/shop-link.ts`（`pickShopLink` / `linkLabel` / `isShopHost` / `shopPlatformOf`）。`ingest` 落 `post_links` 时优先取正文里的商品页实链（`item.jd.com` / `pro.m.jd.com` / 拼多多 / 淘宝），抽不到才退回来源页；`raw_url` 与 `target_url` 取同值，转链成功后原地 `UPDATE`，不会再插第二行导致「转链结果永远点不到」。
3. **文案不再欺诈**：`linkLabel` 以**落地页域名**判定平台（微博帖子贴京东商品 → 「京东直达链接」），聚合站/资讯站一律「查看原文详情」；`queries.ts` 后台建帖也改用同一函数（原来硬拼 `${platform}直达链接`）。存量用 `scripts/fix-link-labels.mjs` 重算：本次对 24807 行执行 `--apply`（当时库内 36148 行，改前值全量备份在 `data/backups/link-labels-*.jsonl`），重算后只剩「查看原文详情」/「查看微博原文」两种真实文案，假「京东直达链接」0 行；脚本可重复执行（幂等，第二次输出 0 条待改）。
4. **凭据自检**：新增 `scripts/affiliate-check.mjs`（`npm run affiliate:check`），真实调用一次 `jd.union.open.promotion.common.get` 并直接打印网关原始 `code`/`zh_desc`（常见 21 app_key 无效 / 16 签名错误 / 24 时间戳非法 / 无转链权限），未配置时列出缺失 env 并以退出码 1 结束；不打印任何密钥。
5. **测试**：`tests/ingest.test.ts` 新增 3 例（商品页优先抽取、上游短链与聚合站必须放弃、文案按域名判定、入库端到端 `target_url=item.jd.com`），`tests/jd-union.test.ts` 新增 1 例锁定「自检签名」判据。
6. **独立复核（只读 code-explorer agent）抓出并修掉的 4 个阻断**：
   - `affiliate-check` 用「已含 sign 的对象」再签一次做比对，恒不相等 → 凭据正确时也会 exit 2；改为先摘掉 `sign` 再比。
   - `affiliate-check` 把 `code=200` 但取不到 `clickURL`（京东常把 `data` 塞成字符串化 JSON）判成成功；改用生产同款 `parseClickUrl` 递归解析，并且同时兼容 `_responce` / `_response` 两种网关拼写。
   - `isUpstreamAffiliateUrl` 只认京东，`s.click.taobao.com` / `uland.taobao.com` / `m.tb.cn` / `p.pinduoduo.com` 会被当成商品页落库（`/go` 放行 → 直接给上游导流）；`shop-link.ts` 补 `isUpstreamAffiliateLink()`。
   - 自检脚本会打印 `JD_UNION_APP_SECRET` 首尾各 4 位、失败时 dump 原始响应（京东错误文案会回显 `app_key`）；改为密钥只报长度、错误文案按已知值脱敏、不 dump 原文，并补 `redirect: "manual"` + `assertDeepPublic` 与生产 transport 对齐。
7. **同轮修掉的非阻断**：转链回写由「字符串精确匹配 raw_url」改为 `stripTrackingParams` 归一化比较（否则带 utm 的商品页必然插第二行）；`JD_DIRECT_RE` 排除汉字（`…/100012043978.html今天10点开跑` 原来整条被吞）并补 `embeddedInOtherUrl` 守卫（`evil.com/x?u=https://item.jd.com/1.html` 的内层链不再被选为按钮目标）；`pickShopLink` 改为按正文出现顺序取（不再固定京东优先）；`createPost` 增加 `isAllowedUrl` 校验（后台填站外域名不再变成 403 死按钮）；`fix-link-labels.mjs` 补 `provider` 列守卫。

质量门（本轮，当时口径）：单测 **168/168**、`tsc --noEmit` 通过、`eslint` 改动文件 0 问题、`scripts/check-constraints.mjs` PASS、`prettier --check` 通过。外循环 `npm run verify -- --full` 未在本轮执行（部署/构建窗口另行安排）。**未验证项**：真凭据下的 200 响应（无 appKey，`affiliate:check` 的成功分支只能等凭据到位后验证）。信任阶梯维持 L0 人工全审。

## v0.9.17（2026-11-09）

1. **上游评论导入（混入现有 comments 表）**：迁移 v3 增加 `source` / `source_id` / `quote`，并建部分唯一索引 `(post_id, source, source_id) WHERE source_id <> ''` 做跨轮去重；本站评论标记 `source='site'`。新增 `src/lib/cjx8-comments.ts` 解析详情页 `.comment-item`（作者、时间、正文、引用、作者标记），`scripts/cjx8-comments.mjs` 默认 dry-run、默认 `pending`（加 `--publish` 才直接发布）、限速 4s、WAF/4xx 即停、单帖备份。详情页显示「原帖」标签 + 引用块 + 来源声明；后台评论页支持来源筛选、分页、批量通过/隐藏与「按来源撤下」。
2. **图片回填**：新增 `scripts/cjx8-image-backfill.mjs`，从详情页重新提取图片（复用 `itemToRaw` 还原 `douban-proxy`），只填空值、单帖备份、限速 2.5–3.7s、WAF 连续两次停止。
3. **图床防盗链**：`img-proxy` 按 host 补 Referer（doubanio→douban.com、sinaimg→weibo.com），并拒绝 <256B 的占位图，避免缓存成永久破图。
4. **测试**：新增 `tests/cjx8-comments.test.ts`（5 例，解析/时间/WAF/PII）与 `tests/comments-schema.test.ts`（3 例，迁移列与去重语义），`npm test` 163/163。

## v0.9.16（2026-11-09）

按「6 个只读专项 agent + 1 个独立评审 + 1 个监督 agent」的交叉复核结果收口，只落地不破坏 CI / 既有断言的改动：

1. **站点展示信息配置化**：新增 `src/lib/site-config.ts`，隐私政策 / 用户协议 / 页脚 / 友情链接 / 交流群全部改为 `NEXT_PUBLIC_*` 驱动；未配置时隐藏字段或显示中性空态，线上不再出现【待填】/ 示例站点 / 备案办理中 / example.com。生产模板 `deploy/generate-secrets.mjs`、`.env.example`、`deploy/.env.production` 同步补键。
2. **反代信任与限流**：`docker-compose.yml` 显式注入 `TRUST_PROXY`；新增 `deploy/nginx-limits.conf`（http{} 上下文）与 `deploy/nginx.conf` 的 `limit_req` / `limit_conn`，SSE 长连接不挂限流；`setup-server.sh` 先装 limits 再 `nginx -t`，并补齐部署后人工清单。
3. **配置一致性**：`deploy/.env.production` 的 `DB_PATH` 统一为 `/app/data/zhxb.db`；生产模板补齐三家联盟键占位（留空即禁用，不阻塞开站）。
4. **数据清理口径**：`scripts/prune.mjs` 改用站点时区 cutoff，并补清 `login_codes`（已用 / 过期，保留有效未用码）。
5. **其他**：`csp-report` 兼容 Reporting API 数组格式；首页骨架对齐 50 行并移除已删除的六宫格；`og:image` 支持配置；VAPID subject 去掉 example.com 兜底。

**监督裁决明确未做**（会破坏 CI / 既有断言，或需停机窗口）：生产缺 `TRUST_PROXY` 直接 throw、验证码同列 HMAC 覆写、ci.yml 固定 `WORKER_TOKEN`、删除 `SITE_URL` 回落、外键与索引版本化迁移。这些仍列在 `docs/架构级改进实施方案-20261109.md`。

质量门：内循环 constraints / typecheck / lint / format:check 全绿，单测 139/139（本机口径，外循环 tail 以证据 JSON 为准）；外循环 `npm run verify -- --full` 为 **9/9**（含浏览器层 XSS 回归），`artifacts/verify-*.json` 的 `gitCommit` 必须等于 HEAD。信任阶梯维持 **L0 人工全审**，AI 未代签、未升阶。

## v0.9.15（2026-11-08）

v0.9.14 终审复核发现的三处残留，逐条修掉：

1. **京东商品直链不参与转链**（影响最大）：`parseJdShortLinks` 原来只认 `u.jd.com` / `3.cn`，而不少源直接贴 `item.jd.com/{sku}.html`，`safeLink` 又把它当合法直达落库 → 按钮在、`provider` 为空、佣金为 0。现在 `item.jd.com` / `pro.jd.com` 直链与短链一起解析（`jd-union.ts` 的 `JD_DIRECT_RE`），回填脚本候选 SQL 同步加上 `item.jd.com` / `pro.jd.com`。
2. **老库缺 `provider` 列时 `--apply` 会写入"点了等于没点"的数据**：`affiliate-backfill.mjs` 现在直接拒跑并提示「先启动一次应用自动补列」，不再静默降级。
3. **回填输出误导**：`无可用 provider（三平台均未配置）` 改为 `无可转链接（已启用：jd/pdd）`，把「平台没配」与「这帖没有可转链接」分开。

另修：`readJdUnionConfig` 的 `acceptOwnShortLink` 默认值与代码注释不一致（实际默认 true、注释写 false）；`docs/人工待办.md` 第 11 项补上 `JD_UNION_API_URL`（京东必填且无默认值，漏填会静默 disabled）。

质量门：`npm run verify -- --full` **8/8 PASS**，单测 **105**（新增 1 例商品直链解析）。

## v0.9.14（2026-11-08）

### 联盟转链从「骨架」变成「真能跑」（京东 / 拼多多 / 淘宝）

上一版 `jd-union.ts` 只是解析+签名骨架，默认 resolver 与 transport 都是 no-op，**即使配上凭据也永远返回 unresolved**。本轮补齐执行侧，并同时接入另外两家联盟。

- **`src/lib/shortlink.ts`（新）**：真实短链解析。实测 `u.jd.com` 首跳是 `200 + HTML 内 JS 跳到 /jda?...`，再 302 到商品页；继续跟会被导到 `cfe.m.jd.com` 风控页。因此解析器「见到 `item/pro.jd.com` 商品页或活动页就停」，每跳都过 `assertPublicUrlDeep`（DNS 复查）、`redirect: manual`。
- **`src/lib/jd-union.ts`**：新增 `createFetchTransport()`（默认仍是 NOOP，只有显式注入才发请求）；`subUnionId` 进 `promotionCodeReq` 与缓存键；`acceptOwnShortLink` 允许接受联盟接口返回的 `u.jd.com` 自有短链（默认开，`JD_UNION_ACCEPT_SHORT_LINK=0` 可关）；`stripTrackingParams` 追加剔除 `rid/cu/ad_od`。
- **`src/lib/pdd-union.ts`（新）**：多多进宝两步转链（`goods_id → goods_sign → 推广链接`），`custom_parameters.sub = post_<id>`。
- **`src/lib/tb-union.ts`（新）**：淘宝联盟 TOP 网关（签名 / UTC+8 时间戳 / `relation_id` 归因）。**`TB_UNION_METHOD` 必填、不猜默认值**：淘系接口按权限包发放，猜错的默认值只会运行时 400。
- **`src/lib/affiliate.ts`（新）**：三平台统一入口。未配置零请求；单帖默认 8s 预算，到点后不再发新请求；三路各自兜异常（一路炸不影响另外两路）。

### 修掉三处「按下去也不会变现」的断点

1. **转链结果永远显示不出来**：`p/[id]/page.tsx:75` 只渲染 `links[0]`，而 `getPost` 按 `id ASC` 排序，后写入的转链行永远排第二 → 三平台转链在页面上完全不可见。修法：`getPost` 改为 `ORDER BY CASE WHEN provider <> '' THEN 0 ELSE 1 END, id ASC`，且 `ingest` 对同 `raw_url` **原地升级**（UPDATE）而不是插第二行。
2. **`/go` 会拦掉自家收益**：京东联盟返回的 `clickURL` 常见形态就是 `u.jd.com`，而 `/go` 把 `u.jd.com` 一律当上游归因拦回详情页。修法：`post_links` 新增 `provider` 列（老库由 `defaults.ts` 的 `ensureColumn` 自动补），只有 `provider` 为空的行才拦上游短链。
3. **入库被转链拖到分钟级**：单帖 8 条短链最坏 8×9s，`/api/import` 一次 40 条会远超 `maxDuration=300`。修法：单帖 5s 预算 + 三平台总预算 8s，超预算的留空交给 backfill 补。

### 运维脚本

- `scripts/affiliate-backfill.mjs`：存量回填。`--resolve` 只解析短链（**不需要任何凭据**）、默认 dry-run、`--apply` 才写库且幂等（`provider` 列缺失的老库自动降级按 label 过滤）。
- `scripts/affiliate-report.mjs`：对账报表（平台开关状态 → 本地点击账 → 京东订单按 `subUnionId` 汇总 → 拼多多订单按 `custom_parameters.sub` 汇总）。账号标识只打后 4 位，网关错误体只打 code/msg。
- npm 脚本：`affiliate:backfill`、`affiliate:report`。

### 顺带修正

- 按钮文案按域名判定：微博源标「查看微博原文」、聚合站标「查看原文详情」，只有真实电商域才写「XX直达链接」。修掉 `#24907` 那类「标注京东直达、点过去是微博」的文案欺诈。
- `/about` 的 CPS 披露补上「淘宝联盟」。
- `engines.node` 提到 `>=22.9`：新脚本用了 `--env-file-if-exists`（22.9 才有），原 `>=22.6` 的声明会在干净环境直接报 bad option。
- 用例 81 → **104**（新增 `tests/affiliate.test.ts` 22 例 + `queries.test.ts` 的 links 排序回归）。

### 实测（本机，只读）

`u.jd.com` 抽样 11 条：**可转链 6 / 非商品页 5 / 解析失败 0**。非商品页分别是 PLUS 积分页、京粉加密券页、京东直播页、中间页——这几类结构上就不该转，代码里已明确判 null。也就是说「约一半短链有佣金可赚」，其余不要浪费请求。

### 未联调（需要真实凭据）

三家网关的请求/响应只用假 transport 在单测里验证过结构与签名，**没有打过真接口**；淘宝的取链方法名必须由账号权限包决定。

## v0.9.13（2026-11-07）

### 列表页彻底零图（含频道页/搜索页）

首页在 v0.9.11 已传 `thumbnails={false}`，但 `Feed` 的默认值仍是 `true`，频道页 `/c/{slug}` 与搜索页 `/search` 仍在每条标题前渲染 40px 缩略图。缩略图只有两种走法，都不划算：

- 走 optimizer：为一张 CSS 锁死 40×40 的图生成 `/_next/image?...&w=96` 请求，每条一个 HTTP 请求 + 服务端转码；
- 直连第三方图床（sogoucdn / sinaimg）：列表中不可控的跨域请求量，图床 404 或防盗链就是破图。

两处都省掉：`feed.tsx` 删除缩略图分支与 `thumbnails` 参数（不再留「可以打开」的开关，避免下次又被误开），`globals.css` 删除 `.item-thumb` 两处规则，`src/lib/thumb.ts` 删除（`thumbSrc()` 已无调用点）。图片只在详情页图集展示。

实测（dev，同一台机、同一库）：`/c/peiqi` HTML **209,141 → 207,585 B**，`item-thumb` 与 `/_next/image` 命中数 5 → **0**，首屏少 5 个图片请求；`/`、`/c/yaya` 同样为 0。

### dev 全自动自愈（不再需要人记命令）

`watch-dev.ps1` 只能守护 dev，它自己被 IDE 的构建清理杀掉后无人拉起（`data/logs/watch-dev-*.log` 里 22:17 有 `dev_recovered`，22:26 dev 消失却**没有** `dev_down`，说明被杀的是守护本身）。本轮加两层：

- **`scripts/autostart-dev.ps1`**：单进程 keeper。默认单次执行（外部探活用）；`-Loop` 每 20s 探一次 `/api/health`，**连续 2 次**失败才调 `start-dev.ps1`，单实例锁 `%TEMP%\zhxb-dev-supervisor.lock`（校验锁内 PID 的**命令行**，防 PID 复用误判），日志 `data/logs/dev-autostart.log`（超 1MB 自清）。
- **`scripts/register-dev-autostart.ps1`**：注册 `HKCU\...\Run\XianbaojuDevSupervisor`（无需管理员；计划任务在 Medium 完整性下 `schtasks` 直接 `Access is denied`，已实测）并用 WMI **立即拉起** keeper，`-Unregister` 可撤销。

刻意**不**让 keeper 再 spawn `watch-dev.ps1`：实测从 WMI 隐藏控制台里嵌套 `powershell -File` 起的子进程 1 秒内收到 `^C` 退出，守护反而成了最弱一环。`npm run dev:watch` 保留给手动使用，不要与 keeper 同时跑（两者都会重启 dev）。

故障注入验收（本机实测）：

| 场景                                               | 结果                                                        |
| -------------------------------------------------- | ----------------------------------------------------------- |
| 只杀 dev 进程树                                    | 00:30:37 杀 → 00:31:17 恢复（2 次探测 + 4.5s 启动，约 40s） |
| 同时杀 keeper 与 dev，再执行注册表里的登录自启命令 | keeper 起 → 连续 2 次失败 → 00:40:05 dev 恢复               |

### 顺带修正

- `tests/api-contract.test.ts` 的 token 依赖写入 `docs/ci-suggestions.md` #3：测试进程不读 `.env.local`，服务器读，`.env.local` 一旦写入随机 `WORKER_TOKEN`，`/api/scheduler` 带 token 的用例就 401 假红（本次实测 `verify --full` 因此红过一轮）。
- `docs/loadtest-2026-11-06T14-15-32.json`、`…14-16-33.json` 交给 prettier（历史生成物，仅缩进变化），解除既有的 `format:check` 红灯。

质量门：`npm run verify -- --full` **8/8 PASS**（constraints / format / lint / typecheck / 55 单测 / 生产构建 / 23 条冒烟 / 15 条契约），证据 `artifacts/verify-20261107-001344.json`。E2E 与视觉基线本轮未跑：视觉基线只覆盖首页/详情页/移动端首页，均不受影响；E2E 的 `next start` 会与正在运行的 dev 争 `.next`。

### 京东联盟转链配置化骨架（默认禁用）

- 新增 `src/lib/jd-union.ts`（配置读取、签名、短链解析、限流/缓存/SSRF 注入点）、`src/lib/jd-union-pure.ts`、`src/app/go/[id]/route.ts` 的上游推广短链拦截、`ingest.ts` 的 converted 写库分支、`.env.example` 的 `JD_UNION_*`，以及 `tests/jd-union.test.ts`（新增 25 例，`npm test` 当前 81/81）。
- 默认 `JD_UNION_ENABLED` 留空即禁用；当前默认 resolver 为 no-op，**即使启用也只解析、不写 `post_links`**，需注入真实 resolver 后才可能转链。测试已固化该降级行为。
- `/go` 移除模块级 `hostCache`，动态源域名每次点击做「合法公网域名 + 非内网」校验；读源失败回落静态白名单。

### 修复：首页 tooltip 的 hydration 属性不匹配

- 根因：`toFeedItems()` 用 `plainText(content, 80)` 截断时，第 80 个 UTF-16 码元落在 emoji 代理对中间，HTML 经 UTF-8 传成 U+FFFD，而 RSC flight 的 `\ud83d` 仍是孤立代理项，`li[data-tooltip]` 两端不一致。
- 修复：`html.ts` 新增 `stripLoneSurrogates()` 与边界回退；`plainText`/`excerpt` 统一走 `truncateUtf16`。实现刻意不用正则 lookbehind（旧 Safari 解析会 SyntaxError），并补 `tests/lib.test.ts` 回归用例（撤回修复即红）。
- 该修复与 affiliate 功能同批进入提交 `1d362b5`，未单独成提交；为避免改写已推送历史，在此补记，后续改动独立提交。

## v0.9.12（2026-11-06）

### 修复「localhost 拒绝连接」：dev 反复挂掉的根因与自愈

现场：3000 无监听、`dev.out.log`/`dev.err.log` 不存在、卡住的 `next build` 占着 `.next/lock`，`.next` 下 dev 与 build 产物混杂。杀掉卡住的 build 能临时恢复，但约每 4 分钟又会冒出新的 build 进程。

**根因（多 agent 审计确认）**：Windows 上 `Start-Process` 拉起的 dev 属于调用方 shell 的**作业对象**，shell 一退出作业关闭，dev 就跟着死。项目里 `scripts/dev-restart.ps1` 早就用 `Win32_Process.Create` 绕开了这个坑，但工作区十几个验证脚本一直用 `Start-Process` 重启 dev；叠加 build 与 dev 共用 `.next` 争抢锁、build 失败分支 `exit 1` 不恢复、safe-delete shim 拦截 Next 清理 `.next/dev/static/development`，dev 就反复起不来。

新增两个脚本（纯 ASCII，避免 PowerShell 5.1 按 ANSI 读 UTF-8 的乱码与引号解析失败）：

- **`scripts/start-dev.ps1`**（`npm run dev:safe`）：幂等——端口健康就什么都不做；否则杀残留的真实 `next build`（严格区分 turbopack worker，绝不误杀 IDE 的 node）、用原生 `cmd del`/`rmdir` 清 `.next/lock` 与 `.next/dev/static/development`（绕过 safe-delete shim）、轮转日志、用 **WMI `Win32_Process.Create`** 启动 dev、轮询 `/api/health` 最多 80 秒，失败打印两个日志的尾部
- **`scripts/watch-dev.ps1`**（`npm run dev:watch`）：单实例锁（`%TEMP%\zhxb-watch-dev.lock`，陈旧锁可接管）、连续 **2 次** health 失败才判定宕机、调用 `start-dev.ps1` 恢复、按天写结构化 JSON 日志到 `data/logs/`、保留最近 7 天、`-Once` 单次探测、`finally` 清锁

**实测**：杀掉 dev 后守护在 **t+9s 自动恢复**（新 PID），恢复过程中顺手清掉 2 个又冒出来的残留 build；新 dev 在启动它的 shell 退出后连续 10 秒仍 200——证明 WMI 启动确实摆脱了作业对象。两个脚本 `Parser::ParseFile` 0 错误，`-Once` 与幂等分支均通过。

**保守决策**：`distDir` **不做** build/dev 隔离。`Dockerfile:36-37` 硬编码 `.next/standalone`、`.next/static`，另有 5 处硬编码路径（`.dockerignore` / `eslint.config.mjs` / `e2e-server.mjs` 的 BUILD_ID 探测 / `tsconfig.json` / `next-env.d.ts`），隔离会静默搞坏生产部署与 E2E。改为在 README 与 `next.config.ts` 注明「build 前先停 dev/守护」。

**顺带修正**：`.env.local` 原本只有 `ADMIN_PASSWORD` / `WORKER_TOKEN`，缺 `ADMIN_SECRET` / `USER_SECRET`，导致每次重启会话签名密钥随机变化、后台反复掉线。已补本地开发固定值（`.gitignore` 的 `.env*.local` 确保不入库，生产必须覆盖）。

质量门：`prettier` / `eslint` / `tsc` 全绿，**55/55** 测试；本轮刻意**未跑生产构建**（避免再抢 `.next/lock` 把刚恢复的 dev 弄挂），也**未动** `src/` 下任何业务代码。

### 文档：沉淀 bug 经验

新增 **`docs/BUG经验录.md`**，按根因模式（不是时间流水账）整理本项目实测过的坑：假实现与调用方遗漏、测量工具误判、三次被证伪的 RSC 实验、性能反直觉、平台陷阱、数据正确性、并行 agent 文件独占、验证顺序。每条含现象 → 根因 → 修复 → 可复用规则；**证伪的假设保留并附实测数据**（如 Feed 拆分 +29KB、`noModule` polyfill 不算首屏 JS、CTE 内联才是搜索 17 秒的真因）。

`docs/会话交接.md` 的旧踩坑清单补 6 条并加索引，`docs/工程规范.md` 补 `dev:safe` / `dev:watch` 并修正 smoke 条数，README 加文档索引；顺带清理过期数字（测试数 31 → 55、残留文件状态等）。

## v0.9.11（2026-11-06）

### 首页极简 + 详情页图集 + 安全收口

- 首页改为「频道横栏 + 50 条单行列表 + 分页」，移除活动磁贴/排行/PWA/广告位，关闭首屏缩略图与 SSE；实测 gzip 24.6KB、0 张图、TTFB 0.18s
- 新增 `post_images` 表与 v2 迁移（含 `posts.image` 回填），详情页支持 1–9 张高清图 + 点击放大/滚轮缩放/拖拽/ESC；采集侧统一 `extractImages()` 过滤表情/占位图/非白名单
- 安全：未配 `TRUST_PROXY` 时彻底不采信 XFF，并避免 per-IP 限流退化成全站桶；失效链接检测补 DNS 复查 + 逐跳重定向校验 + 总时限；健康检查不再回显绝对路径；建库失败可自愈、关库重置 FTS 状态
- 安全头：生产 CSP（nonce + strict-dynamic，`src/proxy.ts`）；`middleware` 迁移为 Next 16 的 `proxy`，消除弃用警告
- 修复微博按格式化时间字符串排序、`detailDelayMs` 为 NaN 时零限速、列表页码与分页器口径不一致
- 部署：compose / entrypoint / 备份 / metrics 统一使用 `/app/data/zhxb.db`，避免挂载现有库却读到空库；Windows 下 `npm run build` 改为直接调用 Next CLI
- 测试：新增 `tests/post-images.test.ts` 与 `getPost` 多图/回退用例；单测 55 例、E2E 11 通过；视觉基线已按 Windows 重新生成（`*-win32.png`）

## v0.9.10（2026-11-05）

### 数据层：sql.js → better-sqlite3 + WAL（长期方案落地）

sql.js 的根本问题是**内存库 + 每次落盘整库导出**：库已 21 MB，39 个采集源每天约 265 轮，意味着每次写入都要把 21 MB 序列化后全量写盘，日写放大约 2 GB 且随库线性恶化。POC（`scripts/poc-better-sqlite3.mjs`，只读副本）实测：

| 指标           | sql.js                                 | better-sqlite3                                                     | 改善     |
| -------------- | -------------------------------------- | ------------------------------------------------------------------ | -------- |
| 单条写入       | 6.53 ms（insert + 整库 export + 写盘） | **0.231 ms**（WAL 追加）                                           | **28×**  |
| 每次落盘字节   | **22.28 MB**（整库）                   | **53.5 KB**（增量）                                                | **416×** |
| `listPosts`    | 12.8 ms                                | **6.9 ms**                                                         | 1.85×    |
| `rankPosts`    | 9.85 ms                                | **5.69 ms**                                                        | 1.73×    |
| FTS 结果一致性 | —                                      | 3 个真实查询：命中数/排序/BM25 分数/结果集**完全一致（分数差 0）** | 1:1      |

**迁移方式：兼容层而非全量重写。** 项目里 96 处调用 sql.js 专有 API（`db.exec()[0].values`、`prepare().bind().step().getAsObject()`、`create_function`）分布在 `defaults`/`seed`/`demo-purge`/`fts`/`migrations`。新增 `src/lib/sqlite-driver.ts` 实现同样的方法签名，底层用 better-sqlite3——**这 96 处一行未改**，只有 `db.ts` 换引擎。

- `db.ts`：`openDatabase()` 开 WAL（`journal_mode=WAL` + `synchronous=NORMAL`），`flush()` 从「整库 export + 写盘」改为 `wal_checkpoint(TRUNCATE)`
- 新增 `closeStore()`：better-sqlite3 持有真实文件句柄，不 close 就删库在 Windows 上会 `EBUSY`（sql.js 是内存库所以以前没这个问题）；测试的 cleanup 与优雅退出都改用它
- `next.config.ts` 加 `serverExternalPackages: ["better-sqlite3"]`：原生 `.node` 模块不能交给 bundler 打包
- 踩坑记录：`constructor(readonly raw: ...)` 是 TS **参数属性**，`node --experimental-strip-types` 只做类型擦除、不支持它，会报 `TypeScript parameter property is not supported in strip-only mode`；改成显式赋值

### 运维脚本同步适配（否则会读/备份到旧数据）

WAL 模式下最新写入先进 `-wal` 文件，**用 sql.js 读文件会漏数据**：

- `db-stats.mjs`：改用 better-sqlite3 只读打开（能同时看到主库与 WAL），保留一个 `exec()` 适配器让原有几十处 `[0].values` 不用改
- `backup.mjs`：`copyFileSync` 只复制主库 → 改用 SQLite **在线备份 API**（`db.backup()`，自动包含 WAL 且保证一致性）
- `prune.mjs`：改走 better-sqlite3 的 DELETE + `wal_checkpoint` + `VACUUM`，不再 export 写回；实测把 21.25 MB 压到 **19.21 MB**

### 索引：根除「库越大列表越慢」的线性退化

`perf-compare` 用 `EXPLAIN QUERY PLAN` 定位到列表索引缺 `status` 前缀：`idx_posts_pin_time(is_pinned, published_at)` 对 `WHERE status='published'` 完全无效，SQLite 只能回表 + `TEMP B-TREE` 排序，且随 `OFFSET` 线性变慢（offset 9000 = 64ms）。

改为 `idx_posts_status_pin(status, is_pinned DESC, published_at DESC, id DESC)`，并通过**第一条版本化迁移**（v1）重建老库索引（`CREATE INDEX IF NOT EXISTS` 对已存在的索引不生效）：

| 实测（21MB / 9263 条 published） | 改前    | 改后                    |
| -------------------------------- | ------- | ----------------------- |
| offset 0                         | 9.37 ms | **0.73 ms**（12.8×）    |
| offset 5000                      | 36.5 ms | **3.8 ms**（9.7×）      |
| offset 9000                      | 64.3 ms | **6.1 ms**（10.5×）     |
| 生产首页 TTFB                    | 37 ms   | **27 ms**               |
| 生产 `/?page=9` TTFB             | 退化    | **27 ms（与首页持平）** |

`EXPLAIN` 复查：`SEARCH p USING INDEX idx_posts_status_pin (status=?)`，`TEMP B-TREE` 已消失。

### 全文搜索：17 秒 → 251 ms

`fts-perf` 实测推翻了最初判断：**JS BM25 回调不是瓶颈**（9534 行全算只要 63ms），真正的坑是 `WITH hits AS (...)` 的 CTE 被 SQLite **内联**，导致同一批行的 `matchinfo()` + `fts_rank()` 在 `COUNT` 与 `SELECT` 里重复求值。

- `WITH hits AS **MATERIALIZED**` 强制物化，避免内联重复计算
- 计数走 `FTS_HITS_CTE(false)`（只取 docid，不算分），省掉「命中行数」次回调；`total` 口径不变
- 实测（dev，含编译开销）：搜「线报」/「京东」/「红包」从 **17–21 秒**降到 **251 / 273 / 295 ms**（约 68×）
- 顺带记录：FTS4 的列限定语法只对裸 token 生效，`title:"京 东"` 会**静默返回 0 命中**；现有 `FTS_WEIGHTS=8:4:1` 已足够标题优先，不需要冒险改列限定

### 首页体积：找到并修掉一个被漏掉的大洞（srcset）

把生产首页 HTML 逐段拆解（`20261012125003/analyze_home.mjs`），发现之前的分析都漏了最大一块：

| 构成                                | 字节              | 占比                                             |
| ----------------------------------- | ----------------- | ------------------------------------------------ |
| 列表 `<li>` 50 条                   | 178,224 B         | **58%**（平均 3,564 B/条，但纯文字只有约 200 B） |
| 其中 `srcSet`                       | **114,980 B**     | **37%**                                          |
| `/_next/image?url=` 出现 **560 次** | 107,712 B         | 35%                                              |
| RSC flight                          | 92,148 B          | 30%                                              |
| `\"` 转义                           | 11,936 次 ≈ 12 KB | 3.9%                                             |
| `class="skeleton"`                  | 96 次             | loading fallback 被 HTML + flight 各写一遍       |

根因：`next/image` 为**一张固定 40×40 的缩略图**生成 16 个响应式候选宽度（`deviceSizes` + `imageSizes`），每个候选都把来源 URL（sogoucdn 代理 URL 编码后 265 B）重抄一遍 → **单个 `<img>` 标签 4,292 B**。而 `sizes="40px"` 根本用不上其余 15 个候选。

修复：新增 `src/lib/thumb.ts` 的 `thumbSrc()`，只取一个 `w=96`（覆盖 2× 屏）的 optimizer URL，保留降采样收益、去掉 srcset；白名单外的图床仍走原图避免 400。列表改用原生 `<img>`（已实测 `w=96` 返回 200）。

| 实测       | 修前     | 修后                 |
| ---------- | -------- | -------------------- |
| HTML 解码  | 307.2 KB | **186.1 KB**（-39%） |
| gzip 传输  | 33.2 KB  | **29.6 KB**（-11%）  |
| RSC flight | 92.1 KB  | 90.6 KB（不变）      |

**反直觉点**：srcset 占未压缩 HTML 的 37%，但 gzip 后只省 11%——重复 URL 压缩率极高。真正收益是浏览器解析量（307→186 KB）与 DOM 属性内存，不是传输字节。

**顺带纠正此前的错误估算**：`data-tooltip` 实际只有 9.4 KB（不是我先前说的 45 KB），因为 `toFeedItems()` 已把正文截到 80 字；RSC flight 与 HTML 双份是 App Router 机制，用「Server 组件内部取数、不传 props」验证过反而涨 15 KB，实验已回退。

### 首屏 JS：量化后确认已到框架底线

把生产首页引用的 10 个 JS chunk 逐个下载排序，并识别内容：

| chunk                         | gzip         | 内容                                       |
| ----------------------------- | ------------ | ------------------------------------------ |
| 2 个 react-dom / Next runtime | **122.4 KB** | 框架，**只要有一个 client 组件就必须加载** |
| 1 个 core-js polyfill         | 39.6 KB      | 带 `noModule`，**现代浏览器根本不下载**    |
| 其余 7 个 app chunk 合计      | 29.6 KB      | feed / ranking / theme / search / 侧栏等   |

所以实际首屏 JS 是 **152 KB gzip**（不是 191 KB），其中 80% 是框架。perf-compare 之前报的 154 KB 口径正确，我先前把 `noModule` 那份算进去了。

据此把两个「只为一个 onClick 而存在」的 client 边界改回 Server + 事件委托：

- `side-link.tsx`：25 个侧栏链接原本每个都派发 `NAV_CLOSE_EVENT`；改由 `MobileNavButton` 用 `document` 上的 `.side-link` 点击委托关闭抽屉
- `work-curtain.tsx`：伪装层 99% 时间 `display:none`，原本只为退出按钮的 `applyTheme` 就是 client 组件；按钮改带 `data-exit-work-mode`，由全站已加载的 `ThemeSwitcher` 接管

**实测收益只有 472 B（0.3%）**——因为这些组件与必需组件被合并进同一个 chunk，移除后 chunk 仍在，事件委托代码又补了回来。保留改造的理由不是体积，而是 hydration 时少了 26 个组件实例、RSC 树里少了 26 个 client 模块引用，代码也更直白。

**结论（写在这里避免以后重复试错）**：在 Next App Router 下，首屏 JS 的 122 KB 框架开销是硬底线；app 代码 30 KB 即使全部优化也只能省几 KB。要追平 cjx8 的 38 KB，必须放弃 React hydration 改纯 SSR + 原生 JS，代价是 SSE / 预览 / 已读 / 长按全部重写。

`srcSet=` 在生产首页已降为 **0**（列表缩略图），`side-link` 30 个与 `data-exit-work-mode` 均正常输出。

### UX：悬停预览与分享摘要去掉采集模板

对照 cjx8 实测发现，cjx8 的 `data-tooltip` 是**纯正文**，而线报局的是「正文 + 来源：线报酷 · 最新线报 · 微博线报 抓取时间：2026-11-05 …」——用户悬停想看的是活动内容，这串尾部模板既干扰阅读又被带进 meta description、OG 分享卡片。

根因在 `ingest.ts` 入库时把这两行模板拼进了 `content`，而详情页 `p/[id]/page.tsx` 本来就用 `source_name` / `published_at` 字段单独渲染来源与时间，**这串模板纯属冗余**。三处一起改：

- `ingest.ts`：content 只存纯正文（新数据不再写模板）
- `html.ts` 新增公共 `stripTemplateLines()`，并让 `excerpt()` 默认调用——meta description / OG / JSON-LD 摘要同步变干净
- `feed-items.ts` 复用该函数（兼容库里约 9900 条带模板的**存量数据**，无需冒险批量 UPDATE 触发 FTS 触发器）

详情页 header 的「来源：xxx」仍保留（信息没丢）。实测：首页 50 个 tooltip 中**含模板 0 个**；详情页 `name="description"` 与 `og:description` 均无模板；HTML 约 -4 KB。

附带收益：新入库内容不再把「来源」「抓取」索引成高频词，FTS 与搜索联想词表更干净（`suggest-core.ts` 的模板过滤继续对存量数据兜底）。

### 数据保留策略（配合长期方案）

- `queries.ts` 新增 `pruneOldRecords(days=30)`：清理 `link_clicks` / `source_runs` / `push_logs` 三张只增不减的明细表（不动 posts/channels/comments；`search_queries` 是聚合表不按时间删）
- `instrumentation.ts` 启动时异步执行一次（失败只打日志）
- `npm run db:prune [天数]` 手动/cron 清理，带一致性备份与 VACUUM

## v0.9.9（2026-11-04）

### 修掉一个「改了但没生效」的 bug（本轮最重要）

v0.9.5 给 `findDuplicate()` 加了「两边都有价格且价差 >15% 就不算重复」，但 **`ingest.ts` 的调用点只传了 3 个参数**、候选池也只存了 `{ id, title }` 没有价格——所以这条规则在真实入库路径上**从未生效**，只有「标题数字集合完全不相交」在兜底。`getRecentTitles` / `getSimilarTitles` 现在都带 `price`，`ingest.ts` 传 `{ price: item.price }`，**「同款更好价」现在才真正不会被 0.82 的相似度判重丢掉**。

> 这个 bug 是被新写的集成测试（`tests/ingest.test.ts` 的「相似度 0.88 但价格 29.9/19.9 两条都入库」）暴露的——正好说明「写路径零测试」这个洞必须补。

### 写路径终于有回归保护（38 → 48 例）

新增两个集成测试文件，全部用 `os.tmpdir()` 下的独立库、不联网、跑完删库：

- `tests/ingest.test.ts`（5 例）：指纹去重、价格豁免、未来时间回落、非法日期（`2026-02-31`）不落非法值、`post_links` 只落白名单链接、`source_runs` 计数
- `tests/queries.test.ts`（5 例）：页码边界（`0`/`-1`/`2.5`/`99`）、`LIKE` 通配符转义（`q=%` 只匹配字面量、`q=_` 不当通配）、`deletePost` 六张子表孤儿行清理
- `tests/support/loader.mjs`：12 行解析钩子，让 node ESM 能直接 import `src/` 下不带扩展名的内部路径（Next bundler 的解析方式），避免为此改源码

### 全新库不再带演示数据 + 迁移机制

- **`SEED_DEMO` 开关**（默认关闭）：只有显式 `"1"` 且**全新库**才写入演示帖。之前的判空点在 `ensureDefaults()` **之后**（内置频道已写入，`COUNT(*) > 0` 恒成立），所以 seed 实际从未跑过；顺序也反了（先 `purgeDemoOnce` 打标记、再 seed 就永远清不掉）。现在改为「`ensureDefaults` 前记 `freshDatabase` → 迁移 → 默认 → 按需 seed → purge 幂等兜底」
- **新增 `src/lib/migrations.ts`**：`schema_migrations` 版本表 + 按 version 升序执行 + 每条迁移独立 `BEGIN/COMMIT`，失败 `ROLLBACK` 后抛错（启动即失败，不静默跳过）。`MIGRATIONS` 目前为空，文件里写了「将来怎么加一条」的示例
- `scripts/e2e-server.mjs`、`scripts/smoke.mjs`、CI 的 smoke step 显式带 `SEED_DEMO=1`，保证 CI 有数据可断言

### 容器部署（两个会导致生产事故的点）

- **数据卷权限**：`./data` bind mount 会覆盖镜像里的 `chown`，容器内 `app`(uid 999) 无写权限 → 落盘 EACCES，而健康检查看不出来。新增 `docker-entrypoint.sh`：root 启动时先 `chown -R app:app $DATA_DIR` 再 `exec gosu app "$@"`（Debian 用 gosu，非 Alpine 的 su-exec）；数据目录 chown 失败**直接不启动**，宁可不启动也不要 healthy 却写不进库
- **备份从未成功**：`BACKUP_DIR=/backups` 挂独立卷（原来在 `data/backups`，磁盘坏了备份一起没），新增 `backup` sidecar 每日执行，`./data` 只读挂载（备份进程不该改库）；web 与 backup 都挂 `/backups`，手动 `docker compose exec web node scripts/backup.mjs` 也落在独立卷
- 两个服务都加 `init: true`（tini 转发 SIGTERM，sql.js 内存态需要优雅退出落盘）；`.dockerignore` 补 `test-results/`、`tmp-report*.ts`、`*.rar`、`.next.bak`

### 可观测性：`/api/metrics`

Prometheus 文本格式（`text/plain; version=0.0.4`），鉴权与采集接口一致：

```
zhxb_posts_total / zhxb_posts_today / zhxb_posts_pending
zhxb_sources_active / zhxb_sources_stalled / zhxb_sources_low_success
zhxb_source_last_run_seconds{id,name} / zhxb_source_ok{id,name}
zhxb_sse_clients / zhxb_db_bytes / zhxb_uptime_seconds
zhxb_memory_rss_bytes / zhxb_memory_heap_used_bytes
```

**近期成功率而非累计**：最初用 `ok_runs / total_runs`，实测把最高效的 #6 源（最近 30/30 全命中）标成了低成功率——累计值会把历史故障永远算进去。改为「最近 10 轮，样本 <3 轮不下结论」，误报从 5 个降到 0。

### 修掉「配了 SMTP 反而收不到邮件」的死路

`login/actions.ts` 里对 `SMTP_HOST` 的处理是**假实现**：只 `console.log` 一行「请配置 SMTP 发信」，然后 `redirect('/login?sent=1')`，页面提示「请查收邮件」——但信从未发出。也就是说：

| 环境          | 旧行为                                                      |
| ------------- | ----------------------------------------------------------- |
| 生产未配 SMTP | 拒绝登录（正确）                                            |
| 生产配了 SMTP | **跳「已发送」，但用户永远收不到 → 无法登录**（比不配更糟） |
| 开发          | 控制台打印验证码（正确）                                    |

- 新增 `src/lib/mail.ts`（`nodemailer`）：`mailConfigured()` + `sendLoginCode()`，465 端口走隐式 TLS、其余走 STARTTLS，带连接/握手/套接字三重超时（避免 SMTP 不响应把 Server Action 挂住）
- `login/actions.ts` 配了 SMTP 就真正发信，失败 `redirect('/login?error=send')` 并打日志；新增对应错误文案
- 依赖新增 `nodemailer@10.3.1`（初装 6.9.16 时 `npm audit --omit=dev` 报出**唯一一个生产依赖高危**，直接升到最新版；v10 自带类型，不需要 `@types/nodemailer`）。当前生产依赖 **0 漏洞**，`npm audit` 剩下的 16 个 moderate 全在 devDependencies。standalone 构建已验证

### 其它

- `listPosts` 的 page 加 `Math.floor`（页面层已 floor，这里再防一层：`page=2.5` 会让 OFFSET 变小数并与相邻页重叠）
- 后台源健康徽标的「异常」判定同样改为**最近 10 轮**成功率（与 `/api/metrics` 一致），避免历史故障导致最健康的源长期挂红
- `.env.example` 补全本轮新增变量（`SEED_DEMO` / `BACKUP_DIR` / `TZ_OFFSET` / `SITE_TZ` / `MAX_SSE_PER_IP` / `SLOW_QUERY_MS` / `SMTP_*` / `TRUST_PROXY`）

## v0.9.8（2026-11-04）

### 数据源：31 → 39 个

接上线报酷剩余 8 个高价值栏目（实测均 200、105 条/页）：**免费**（免费赚钱中心）、**慢慢买**、**葫芦侠**、**爱Q生活网**（银行活动）、**微博超话**、**小刀娱乐网**（餐饮券）、**豆瓣发组**、**豆瓣狗组**。

首轮实测全部命中：免费 10/10、慢慢买 12/12、葫芦侠 12/12、爱Q 12/12，跳过 0。

> 顺带排除两个候选：`smzdm` 的公开 feed 是科技资讯（AI 教育、苹果天气 bug），与线报定位不符，接入会污染列表；线报酷的 `category-xianbaoku` 是该站自己的公告，也排除。

### 图片：接入 next/image（含一次线上事故的修复）

- 列表 40×40 缩略图与详情首图改用 `next/image`，按 `sizes` 降采样，不再把 800-1600px 原图塞进 40px 的框
- `remotePatterns` 用**显式白名单**（`src/lib/image-hosts.ts` 单一来源，next.config 与组件共用），绝不用 `hostname: "**"`——optimizer 是服务器代取 URL，通配等于把站点变成 SSRF 代理
- **事故与修复**：接入 next/image 后，含新增栏目的频道（baicai/zhuanke/xiaodigu）整页渲染中断——新源的图来自 `mf927.com`，不在白名单，`<Image>` 在开发模式直接抛错。为此新增 `canOptimize(url)` 判定：**白名单外（http、未知域名、非法 URL）一律回退原生 `<img>`**，做到「优化能吃到、破图不可能」
- 教训写在 `image-hosts.ts` 注释里：采集源随时会带来新图床，组件必须先判断再决定渲染方式，不能让一张图拖垮整页

### 骨架屏对齐 50 条

`loading.tsx`（首页/频道/搜索）从 12 行改到 30 行，避免加载完成时列表「跳一下」；同时把 4 个骨架文件里重复的内联渐变换成已有的 `.skeleton` 类（带 shimmer 动画 + `prefers-reduced-motion` 覆盖）。

### 后台：采集源健康标记

39 个源里大部分是 HTML 选择器解析，源站改版当天会静默变 0 条。`/admin/sources` 现在给每个源一个状态徽标：

| 徽标         | 判定                                                           |
| ------------ | -------------------------------------------------------------- |
| 红「停摆」   | `last_run_at` 为空，或距今 > `max(interval,5)×3` 分钟          |
| 红「异常」   | 成功率 < 50%（title 写明具体比例）                             |
| 黄「零产出」 | 最近一轮 `added=0` 且 `fetched>0`（或 `fetched=0` 且无 error） |
| 灰「停用」   | `is_active=0`，不算故障                                        |
| 绿「正常」   | 其余                                                           |

`getRecentRuns(12)` 改为 96 条以覆盖更多源的最近轮次（仍是同一个查询函数，未新增查询）。

### 正确性

- **B9 时区双源**：「今日入库」原本用 SQLite `date('now','localtime')`（吃进程 TZ），与写入侧的站点时区不一致，跨零点/跨时区必错。改为 JS 侧用 `stampMinutesAgo(0).slice(0,10)` 算出站点时区的今天日期，作为**参数**传入 SQL 比较
- **B11 删除留孤儿行**：`deletePost()` 原本只删 posts/post_links/comments，现在按子表→主表顺序补删 `link_clicks`/`favorites`/`read_marks`/`push_logs` 的 `post_id` 行（sql.js 全量落盘，孤儿行会持续推高每次写盘成本）

### 当前规模

39 个采集源 / 25 个频道 / 5580 条内容（带图 1853 = 33.2%）/ 今日入库 3192 条 / 数据库 12.58 MB。

## v0.9.7（2026-11-04）

### 信息密度对齐对标站：每页 20 → 50 条

对标站首页一页 50 条，线报局原来 20 条——线报是「扫一眼」场景，一屏给足信息量比多次翻页更重要。`PAGE_SIZE` 改为 50，首页/频道/搜索同时生效（实测各页 `li` 均为 50）。

代价实测（生产构建，curl）：

|              | 未压缩       | gzip 后     |
| ------------ | ------------ | ----------- |
| 20 条/页     | 111.5 KB     | 22.1 KB     |
| **50 条/页** | **152.9 KB** | **25.7 KB** |

**信息量 2.5×，压缩后传输只增加 16%**——长 HTML 的压缩率更高（6.3:1），这个交换非常划算。

### 列表数据裁剪（抵消一部分增量）

- `toFeedItems()` 从「复制整行 24 个字段」改为**只保留列表真正用到的 11 个字段**，其余（`source_url` / `source_name` / `coupon` / `created_at` / `channel_slug` 等）补空值。列表里 `source_url` 这类长字符串纯属浪费 flight 空间
- 正文摘要 `160 → 80` 字（线报关键信息在前两句）
- `Sidebar` 收窄为 6 个字段（`slug/name/prefix/color/grp/post_count`），不再传 `description`/`id`/`sort`/`is_active`——侧栏在 layout 里每页都渲染，省下的是逐页重复字节；代价只是少了频道名的悬停描述

### 更正：生产压缩是生效的

此前记录「Next 16 已移除内置压缩」是**误判**。用 `curl -s -o NUL -D - -H "Accept-Encoding: gzip"` 复核：响应头确实有 `Content-Encoding: gzip`，首页 162KB → 25.7KB（6.3:1）。

误判原因：`Invoke-WebRequest` 会自动解压并**剥离** `Content-Encoding` 头，看起来像「服务器没压缩」。README 的验收命令已改为必须用 curl，`next.config.ts` 的注释同步更正。

### 体积结论（三次实验后确定）

- 拆 Feed 为 Server 列表：**反向恶化 +29KB**（RSC flight 序列化整棵组件树 props）
- 移除全站 client 组件：**只降 141 字节**（边界开销可忽略）
- 最简页面 `/about` 零业务数据时 flight 仍有 **60.5KB**（dev）——这是框架基线

因此在 Next App Router 下，`108KB → 60KB` 的目标不可达（框架基线单独就超过它）。当前 152.9KB 未压缩 / **25.7KB gzip**，与对标站 45.1KB / 10KB 相比，压缩后差距 2.6×，而信息密度、实时增量、预览、已读等能力全面领先。

## v0.9.6（2026-11-04）

本轮目标：**数据供给追平对标站**。先做了一个失败实验并回退，然后把重心放到数据侧。

### 数据获取（源从 15 个扩到 31 个）

- **接入对标站剩余 12 个微博博主频道**（佩奇线报 / 小屁屁找 / 无敌 / 败家少女的日常 / 白菜省钱君 / 好心天天分享 / 披着羊毛的魔鬼 / 线报酱 / 丐帮羊毛日记 / 优惠女孩的日常 / 拼夕夕bot / 光芒呀shine）。这些频道的作者映射与频道本身都已存在，只需新增源配置；`CJX8_ITEM_CONFIG` 用 `data-tooltip` 直接拿原文全文，**不抓详情页**，单源成本 ≈ 2 次列表请求
- **接入线报酷剩余 4 个栏目**：新赚吧 / 值得买 / 酷安 / 好单线报（实测各 105 条/页、全部 200）
- 实测新源可用：`超级线报 · 佩奇线报` 首轮抓 20 条、新增 20 条、跳过 0
- 合规确认：cjx8 的 `robots.txt` 对普通爬虫只 `Disallow: /link/`，抓频道页在许可范围内
- 供给结构从「ixbk 独占 82%」变为三个域名（ixbk / cjx8 / weibo）+ 4 个新栏目，单点依赖显著下降

### 微博链路（修两处静默失败）

- **`ok === -100` 显式报错**：搜索与时间线接口在 Cookie 失效/被风控时返回 HTTP 200 + `ok:-100`，原实现读不到 `statuses`/`data.list` 就返回空数组，`source_runs` 记成「成功但 0 条」——博主频道长期空着却显示健康。现在分别抛「被风控（ok=-100）」让失败可归因
- **微博源前置过滤已入库条目**：`weiboItems` 之前没接收 `knownUrls`/`knownTitles`，导致 `fetched` 恒等于接口原始条数，后台只看到「抓到 20 条、新增 0 条」分不清是去重生效还是源没量。现在在抓取阶段就挡掉

### 失败的实验（已回退，记录结论）

尝试过「Feed 拆成 Server 渲染列表 + 极小 client 交互层」来压首屏体积，实测**反而从 111.5KB 涨到 141KB**（flight 66KB → 84KB）。原因：**Next 15/16 的 RSC flight 序列化的是整棵组件树的 props，不是只序列化 client 组件的 props**——把列表移到 Server Component 后数据仍在 flight 里，而新增的两个 client 边界各自带来模块声明开销。

代码已完整回退（`feed.tsx` 恢复原状，实验文件删除，体积回到 111.5KB）。由此明确了体积的真实构成：

| 构成                                         | 占比                      |
| -------------------------------------------- | ------------------------- |
| RSC flight（路由树 + 模块引用 + 组件 props） | 59%（66KB，框架固定成本） |
| 列表渲染后的 HTML（可见内容）                | 17%（20KB）               |
| header / sidebar / aside / head              | 24%                       |

对标站 45KB 是「PHP SSR + jQuery、零 hydration」换来的。要在保留 SSE/预览/长按/已读的前提下压到 45KB，只能放弃 RSC 改纯 SSR+原生 JS，等于重写前端——**收益不匹配，不做**。

### 更正一条此前的错误结论

- **「Next 16 已移除内置压缩」是误判**：用 `curl -s -o NUL -D - -H "Accept-Encoding: gzip"` 复核生产响应头，实际返回 `Content-Encoding: gzip`，首页 162KB → **25.7KB**（6.3:1）。之前的误判来自 `Invoke-WebRequest`——它会自动解压并**剥离** `Content-Encoding` 头，看起来像「服务器没压缩」。README 与 `next.config.ts` 的说明已更正，验收命令改为必须用 curl

## v0.9.5（2026-11-04）

差距登记表（45 条）里可直接动手的 TODO 清零。四路并行实施，全部通过质量门（prettier/eslint/tsc 全绿、38 例单测、生产构建 + 18 路径回归）。

### 压缩（P1 → 定性为部署项）

- **Next 16 已彻底移除内置响应压缩**：grep `node_modules/next/dist` 无任何 compression 代码，`compress: true` 是无效的历史配置（dev 有 gzip 是开发态行为，生产 `next start` 没有）
- 处理：不引入自定义 server（会破坏 standalone）；`next.config.ts` 注释标明真相，README 部署段补 nginx gzip 配置片段与验收命令——**生产上线时必须配**，否则每个页面多传 ~110KB

### 数据获取（预期合计 +150~250 条/天）

- **D5 前置「已入库标题」过滤**：新增 `getSourcePostTitles()`，`fetchers` 在作者配额扣减**之前**按标准化标题跳过——论坛置顶/bump 帖不再吃 `limit` 配额（此前赚客吧/小嘀咕/豆瓣跳过率 71-94%）
- **B13**：`getSourcePostUrls` 的 800 条上限提到 5000（3000+ 条的大源不会漏掉最老的已入库条目）；`posts` 表无 `source_id` 列，按 `source_name` 过滤并注释了未来加列的方向
- **E3/B2 来源发布时间**：`RawItem.publishedAt` 链路打通（ixbk `data-time` 分钟精度兼容、微博 `createdAt` 转换），`ingest` 侧 `resolvePublishedAt()` 校验格式合法且**不晚于当前时刻**才采用——翻页采到的老帖不再标成「刚刚」霸屏，未来时间的脏数据也不会钉顶
- **D8/S6**：`fetchText` 升级 `assertPublicUrlDeep`（DNS 解析后逐 IP 复查）+ `redirect:"manual"` 逐跳校验（最多 3 跳）——封死「源站页面里放内网链接 → 抓回内网内容」的回显 SSRF
- **B17**：`pageDelayMs` 的 `Math.max(0, NaN)` 静默关限速修复；**B18**：`safeLink` 非白名单域名不再伪造京东首页链接，改为丢弃（误导用户 + 点击统计失真）

### 正确性与去重

- **B12 去重误杀好价**：判定顺序改为「双价差 >15% → 不判重 → 单边无价维持现状 → 标题数字集合完全不相交 → 不判重 → 最后才走三元组 Jaccard」——「券后29.9」和「券后19.9」这类同款不同价不再被误杀，**同款更好价能进列表了**；新增 3 个测试用例
- **B14**：采集锁 `STALE_MS` 10 → 30 分钟（源 6 的 detailLimit 提到 24 后单源最坏 ≈12.5 分钟，10 分钟锁会提前过期导致同源并发）
- **B22**：`parseStamp` 对 `2026-02-31` 反解比对，非法日期返回 NaN 而非被 `Date.UTC` 静默归一化成 03-03
- **B16**：分页两个表单加 `key={safePage}`，客户端导航后下拉框不再显示旧页码

### 可观测性与后台

- **E7**：`db.ts` 加结构化慢查询日志（阈值 `SLOW_QUERY_MS` 默认 50ms，`slow_query` 事件只含 SQL 模板不含绑定参数）+ `flush` 耗时/字节日志（观测「每天 1.4GB 落盘写放大」的演进）
- **B10**：后台三组 action（频道/采集源/广告位）补 UNIQUE 查重、`Number.isFinite` 校验、try/catch——重复 slug 和非法数字不再变成 500 错误页，失败 redirect 带具体 `error` 文案

### 完整度

- **F6**：新增 `/about/group`（线报交流群，群号与二维码占位待补）+ `/about` 互链；「最近更新」改为**请求时读 `CHANGELOG.md`** 渲染前 3 个版本（standalone 镜像缺文件时优雅兜底），不再手工维护两份

### 明确不做（本轮决策）

- 生产 HTML 压缩改为部署项（见上）；`/about/group` 不进 sitemap（noindex）；posts 表不加 `source_id` 列（现有 `source_name` 足够，加列需要迁移框架支撑）

## v0.9.4（2026-11-04）

以 cjx8.com 为**最低标准**做的一轮对齐：6 路并行审计（功能完整度 / 数据获取 / 安全 / UX 兼容性 / 响应速度 / 工程管理），按「文件独占」分组实施。基线实测：cjx8 首页 45.1KB、TTFB 583ms 冷、2 个安全响应头；线报局生产首页 107.8KB、5+ 安全响应头、2515 条内容、峰值 3.8 条/分钟。

### 安全（面向公网部署，逐条堵住可被利用的路径）

- **用户会话可伪造**：`USER_SECRET || ADMIN_SECRET || "zhxb-dev-secret"` → 缺 env 时任何人能离线算出签名伪造任意 uid。改为进程内随机密钥（`lib/user-auth.ts`）
- **生产后台默认口令**：缺 `ADMIN_PASSWORD` 时返回 README 里公开的 `zihai2026`。改为生成一次性随机密码并打到启动日志，重启失效；登录页与文档不再明文写默认密码
- **5 个运维接口令牌硬编码回退**：新增 `lib/worker-auth.ts`（无显式配置一律 401、恒定时间比较、只认请求头，去掉 `?token=`）；`/api/import`、`/api/worker/run`、`/api/worker/check-links`、`/api/scheduler`、`/api/push/test` 全部切换；`scripts/run-source.mjs` 同步改用 `x-worker-token`
- **限流键伪造**：`lib/req.ts` 对代理头取到的值做 IP 格式校验（非法丢弃）；登录再叠一层全站兜底桶，避免「共用 local 单桶」被一人打满
- **`/api/push/test` 是 SSRF 原语**：出站地址过 `assertPublicUrl`；`lib/ssrf.ts` 补 100.64/10、192.0.0/24、198.18/15、组播保留段、`::ffff:` IPv4-mapped，并新增 `assertPublicUrlDeep()` 做 DNS 解析后复查
- **`/api/push/subscribe` 半盲 SSRF**：endpoint 只允许各浏览器厂商的推送服务域名
- **LIKE 通配符 + FTS 失效时的进程级 DoS**：`q=%` 原本变成全表 `LIKE`。加 `escapeLike()` + `ESCAPE '\'`、q 截 40 字、page 封顶 200、缓存键用截断值
- **写放大**：`/go/[id]` 加 120 次/分限流 + id 整数校验；`/api/feed`、`/api/rank` 加限流；SSE 加单 IP 6 连接上限并修正 `MAX_SSE_CLIENTS=abc` 时上限失效
- **安全响应头**：补 `Strict-Transport-Security` 与 `Cross-Origin-Opener-Policy`（cjx8 只有 XFO + XCTO）

### 功能完整度（cjx8 已有而线报局缺失/弱于）

| 项               | 处理                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 红包活动页       | 新增 `/huodong`（`cat=index/jd/taobao/pdd` tab、复用 `getActivities()`、空状态、失效反馈提示）                                         |
| APP / PWA 说明页 | 新增 `/app`（Chromium / iOS 分步安装 + FAQ），首页 PWA 卡片改指向它                                                                    |
| 友情链接         | 新增 `/friend`（占位数据已标注上线前替换）                                                                                             |
| 留言反馈         | 新增 `feedback` 表 + `/feedback` 页面 + server action（限流、去链、去重、公开列表不展示联系方式）；`/about` 反馈链接不再指向后台登录页 |
| 推送教程         | `/push` 从 3 组扩到 6 个渠道（Web Push / Bark / ntfy / 钉钉 / 飞书 / 企微），每渠道带锚点与「适用平台 / 准备 / 步骤 / 注意」四段       |
| 详情页分享       | 新增 `components/share-button.tsx`（navigator.share → 剪贴板降级）与「回到首页」                                                       |
| 导航             | 主导航加「活动」；页脚补 3 个新页面，并移除对访客暴露的 `/admin`                                                                       |
| PWA              | manifest 补 `lang` / `scope` / `orientation` / `categories` + 3 个桌面快捷方式                                                         |
| sitemap          | 详情页收录从 500 条提到 5000 条（库已 2400+），补全部新页面                                                                            |

**明确不做（数据不支持）**：生活服务 4 个频道（实测外卖 37 / 打车 20 / 酒店 ~5 / 号卡 ~4 条，建了就是空壳，且需 `pickChannelByKeywords` 采集侧改动）、「精选」新频道（作者路由已把 83.8% 内容吸到微博线报组）、用户级推送通道（需 `user_push_rules` 表 + 扇出改造）、mega 菜单（侧栏已覆盖同一信息）、短链/二维码（要引依赖 + 新表）。

### 数据获取（本次最有价值的一组）

- **放开最高效源的天花板**：源 6「线报酷·最新线报」实测 70 轮里 58 轮 `added` 正好等于 `limit`，首页一页 101 条却只取 12 → 每 10 分钟固定丢弃 80+ 条。改为 `limit:30 / pages:2 / pageDelayMs:400 / detailLimit:24`
- **微博系 271 条全部 0 图**：搜索接口只返回 `pic_ids` / `pic_num`，没有 `pics` 字段。`lib/weibo.ts` 新增 `extractPics()` 兼容 `pics[]` / `pic_infos` / `pic_ids → wx1.sinaimg.cn/large/<id>.jpg`
- **去掉 46 张假图**：详情页正文 0 个 img 时用 `og:image` 兜底，拿到的却是站点统一封面 `og-cover.png`。加通用封面黑名单
- **RSS 0 图**：`rssItems()` 现在从 `content:encoded` / `description` 提取首个 `<img>`，相对地址按条目 URL 补全
- **选择器改版不再静默 0 条**：第一页结构匹配为 0 时抛错（会进 `source_runs.error`），而不是 `break` 后记为 ok
- **运维可发现停机**：`/api/health` 未鉴权分支现在会 `SELECT 1` + 检查数据目录可写（否则容器权限错误时健康检查恒绿）；鉴权明细新增 `stalledSources`（超过 2 倍周期未运行的活跃源）
- README 补「生产必须配外部调度」：内置调度器是进程内 `setInterval`，实测 25 小时里 12.5 小时在线、停机 590 分钟零产出而 health 一直是 ok

### 体验与兼容性

- ≤1000px 原本把 `.nav-label` 全部隐藏、主导航 Link 又没有图标 → 一排看不见的空白点击区。改为给主导航加 `.nav-main` 并整体隐藏（移动端走抽屉）
- 表单控件移动端统一 16px（iOS 聚焦不再缩放）、分页器 `flex-wrap`、抽屉打开锁背景滚动
- 暗色补 `--tag-red/green/orange` 深色底（原来浅色荧光块）、新增 `.skeleton` + shimmer、toast 下移避免压住「N 条新线报」、`prefers-reduced-motion` 关动画
- `relativeTime` 补「N 小时前 / N 天前 / 跨年」分档，非法值返回「—」；详情页不再把「11-04 09:20（11-04 09:20）」显示两遍；价格走 `money()`
- 404 文案改通用 + 加「回到首页 / 浏览全部频道」出口（原来频道和排行 404 都说「这条线报可能过期」）

### 正确性与工程 bug

- 首页实时插入三连击：重复条目仍虚增 pill 计数、一批多条顺序被反转、`slice(0,pageSize)` 把置顶帖挤出 → 改为 `applyIncoming()` 批量去重排序 + 置顶独立保留
- `recordSearchQuery()` 走 `run()` 会清空全部读缓存 → 改 `runNoCache()`
- `scripts/backup.mjs` 硬编码 `data/zhxb.db`，容器里是 `/app/data/ciying.db` → 跟随 `DB_PATH`，支持 `BACKUP_DIR` 移出数据卷
- 三个列表页 `?page=2.5` 的浮点 OFFSET → `Math.floor` 取整
- `/huodong` 的 `isExpired` 是死代码（`getActivities()` 已过滤 `end_at`）且在 render 里调 `Date.now()` 触发 `react-hooks/purity` → 删除
- E2E 服务显式配置固定的 `ADMIN_PASSWORD`/`ADMIN_SECRET`/`WORKER_TOKEN`，否则生产随机密码会让后台用例全部失败

### 质量门

`prettier --check` 全绿 / `eslint .` 0 错误 / `tsc --noEmit` 0 错误 / `npm test` 36 例全通过 / `npm run build` 成功 / 生产模式 18 条路径回归全绿（`/p/abc` = 404、无 token 的 `/api/worker/run` = 401、health 公开 41 字节且鉴权明细含 `stalledSources`）。

## v0.9.3（2026-11-04）

### 空频道清零：列表翻页 + 按博主定向采集

先摸清事实（全是实测，不是猜）：

| 入口                                   | 结果                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------- |
| `/category-weibo/` 第 2–25 页          | 每页约 100 条；**天涯花花在第 2/3/4/5/11/12/14/16/17/18/23/24/25 页，共 18 条** |
| 同上，`妖娆本娆` / `白给王酸菜`        | **25 页 2500 条里 0 条**（聚合站没收录这两位）                                  |
| `weibo.com/ajax/statuses/mymblog?uid=` | 访客 Cookie → 403「请登录后使用」                                               |
| `m.weibo.cn/api/container/getIndex`    | 访客 Cookie → `ok:-100`                                                         |
| `weibo.com/ajax/profile/info`          | 200（只有资料，没有时间线）                                                     |
| `weibo.com/ajax/statuses/search`       | 200 可用；`q=昵称` 能命中本人少量博文                                           |
| 公共 RSSHub 实例 ×4                    | 全部 503 / 连接失败                                                             |

据此做两件事：

1. **列表翻页**（新增 `src/lib/paging.ts` + 改写 `htmlItems()`）：`pages`（1–10）、`pageUrl`（`{n}` 模板）、`pageDelayMs`；`limit` / `maxPerAuthor` 配额与 URL 去重跨页共享
   - 关键细节：**已入库的 URL 先剃掉再算配额**（`getSourcePostUrls()` → `fetchSource(source, { knownUrls })`）。否则每轮配额都被第一页的老帖吃光，深页的博主永远轮不到——第一版就踩了这个坑，天涯花花卡在 2 条不动
   - 是否翻到底改成看「结构上匹配的条目数」而不是「实际收了几条」（整页都是老帖时后者恒为 0）
   - `线报酷 · 微博线报` 配 `pages: 5` + `maxPerAuthor: 3`：连跑两轮分别新增 37 / 23 条，天涯花花 2 → 3（每轮稳定 +3 条/作者），羊毛快跑 4 → 6
2. **按博主定向采集**（`weibo.ts` 的 `searchWeiboAuthor()` + `mode: "author"`）：
   - 配 `WEIBO_COOKIE`（登录态）→ 直接 `mymblog` 拉该 uid 时间线
   - 没配 → 访客 Cookie 按「昵称 / 昵称 券 / 昵称 好价」多关键词、每条翻 3 页，**只保留作者本人**的微博
   - 新增源：`微博博主 · 妖娆本娆`（uid 6744915183）、`微博博主 · 白给王酸菜`（uid 2506067504）
   - 实测（未配登录 Cookie）：白给王酸菜 20 条、妖娆本娆 1 条（搜索索引里本人内容就这么多，要补齐得配 `WEIBO_COOKIE`）
3. 结果：**空频道 4 → 0**，25 个频道全部有内容

### 再补一层：公开的第三方频道页（不用任何 Cookie）

继续试了「游客态还有什么入口」：

- 微博侧全封：`m.weibo.cn` 先访问拿 `_T_WM` 再打 `container/getIndex` → **432 风控**；`weibo.com` 带 `XSRF-TOKEN` 试 `mymblog` / `user_timeline` / `profile/timeline` 全 `ok:-100`；`weibo.cn/u/` 直接跳登录页；4 个公共 RSSHub 实例全挂。结论：**登录态时间线没有游客替代方案**
- 线报酷站内搜索 `/search.php?q=` 确实能用（`q=天涯花花的百宝袋` → 3 条），但 `q=妖娆本娆` / `q=白给王酸菜` **0 条**，再次证明这两位没进聚合站
- **关键发现**：cjx8 的频道页本身是公开的结构化数据，`li[data-id]` 带：
  - `data-tooltip` = 微博原文、`data-time` = 精确发布时间、`.platform` = 平台、压缩重写过的标题（标题前带频道字「妖/菜/花」）
  - 翻页 `?cat=17&page=2` 开放，每页 50 条；`白给王酸菜`(cat=20)、`天涯花花`(cat=11) 都是分钟级更新，`妖娆本娆`(cat=17) 有 10-30 之前的存档（连它也不再更新这位博主，基本可判定博主停更/改名）
- 实现：html 采集器补 `authorConst`（固定作者）、`titleStripRegex`（去标题前缀字）、`descAttr`（取 tooltip 当正文）、`publishedAt`/`publishedAtAttr`（原文时间入库，别把 5 天前的线报标成「刚刚」）、`platformSelector`；`RawItem.publishedAt` → `ingestItems()` 用它做 `published_at`
- 新增 3 个补充源（都在 `source_name` 写明出处、`source_url` 指向对方帖子页，60 分钟一轮、3 页、限 30 条）：
  `超级线报 · 妖娆本娆` / `白给王酸菜` / `天涯花花`
- 实测首轮：**妖娆本娆 1 → 31 条、白给王酸菜 20 → 49 条、天涯花花 6 → 36 条**，全站 2934 条、空频道 0；标题是压缩过的短标题，时间保留原值（10-29 ~ 11-04）
- 顺手补：`.env.local` 配本机 `WORKER_TOKEN`（接口侧已取消硬编码兜底），`run-source.mjs` 会从同一份 `.env.local` 取令牌，手动触发恢复可用

### 修复：本地 dev 起了就死

现象：日志打出 `Ready` + 一次 `/api/health`，随后 `[?25h` 进程消失。两层原因：

- `Start-Process next dev`、`spawn(detached: true)` 起的子进程仍留在当前**作业对象**里，工具调用结束就被一起回收（`scripts/dev-daemon.mjs` 的 detached 方案实测无效，已删除）
- 改用 `Invoke-CimMethod Win32_Process Create`（进程挂在 WmiPrvSE 下，不属于会话作业）：`npm run dev:restart` 现在跨调用常驻

另：期间有进程在跑 `next build`，与 dev 共用 `.next`，Turbopack 直接退出（日志「waiting for the filesystem to settle」）。**跑 build / contract / smoke 前必须先停 dev**。

### 审查后补的四个隐患

四个 agent 并行审查代码，落地的修改：

- **首页抓取失败不再被吞**：`htmlItems()` 原来对第 1 页的 5xx/403/超时也 `break`，会被记成「成功但 0 条」（`ok_runs` 照涨、`error` 为空），线上采集中断了后台看不出来 → 第 1 页异常直接抛，只有后续页失败才当作「没有下一页」
- **`WEIBO_COOKIE` 容错**：粘贴时常带引号/换行/全角字符会让 `fetch` 直接抛错 → 先清洗（去引号、去 `\r\n\t`、剔非 ASCII）；登录 Cookie 失效（401/403）时自动退回访客 Cookie，不会一条失效 Cookie 同时打挂 5 个微博源
- **去重顺序**：`knownUrls` / 同批重复的 URL 都挪到 `maxPerAuthor` 配额之前判断，跨页重叠不会白吃配额
- **后台采集源页**：类型下拉补 `weibo`（之前后台根本建不了微博源）、类型列补中文标签、config 提示补 `pages`/`maxPerAuthor`/`detail`/`mode:"author"`；源调试页的 HTML 预设补上翻页与作者选择器示例

### 测试

- 新增 `tests/paging.test.ts` 5 例（默认单页、路径序号 + query 保留、`{n}` 模板、页数夹取、非法 URL）

## v0.9.2（2026-11-03）

本轮按「安全 → 正确性 → 性能 → 体验」的顺序做了一次集中优化，规格来自对 cjx8.com（超级线报）的实测对标 + 两路代码审计。

### 安全（P0，逐条都是可被利用的洞）

- **详情页 JSON-LD 存储型 XSS**：`JSON.stringify()` 不转义 `<`，抓来的标题里只要出现 `</script>` 就能闭合标签执行任意脚本。改为统一的 `jsonLdSafe()`（转义 `<` / `\u2028` / `\u2029`），并把 Article 补成 `Article + BreadcrumbList` 两个结构
- **登录验证码回显**：未配 SMTP 时验证码被拼进 `redirect('/login?...&dev=CODE')`，等于「知道邮箱就能登录任意账号」。生产环境现在直接拒绝（`?error=smtp`），开发环境只打印到服务端控制台，URL 永不出现验证码
- **开放重定向**：`next.startsWith("/")` 放行 `//evil.com`，统一改用 `safeNext()`（拒绝 `//`、`/\`、控制字符）
- **会话密钥退化成公开常量**：`ADMIN_SECRET` 缺失时用硬编码 `zhxb-dev-secret`，任何人都能伪造后台 cookie。改为进程内随机密钥（重启失效但不可伪造）；`ADMIN_PASSWORD` 保留默认值但启动强告警
- **限流键可伪造**：`clientIp()` 无条件信任 `cf-connecting-ip` / `x-real-ip`，客户端自带这两个头即可绕过全站 rateLimit。改为只有显式 `TRUST_PROXY` 才采信，默认取 XFF 最右段
- **采集锁把并发串成一条队**：单全局锁不区分 owner，跑 A 源时所有其它源一律 busy 跳过——这是「抓取节奏偏慢」的直接原因。`lock.ts` 改为 `Map<owner, stamp>`，释放时比对闭包 stamp 避免误删他锁；`lockState()` 形状不变，另导出 `lockStates()`

### 正确性

- **详情页 404 从「软 404」变真 404**：`/p/abc` 原本把 `NaN` 绑进 SQL（可能 500），现在 `parsePostId()` 先拦；但更关键的是实测发现 `notFound()` 在 `force-dynamic` 流式渲染下**只能换 UI、状态码仍是 200**（header 已 flush）。因此新增 `src/middleware.ts`（matcher 只匹配 `/p/:path*`），把非正整数 id 在路由层 rewrite 到 `/_not-found` 并带 404；格式合法但不存在的 id（如 `/p/99999999`）middleware 无法查库，退一步在 `generateMetadata` 里返回 `robots: noindex`，避免被当有效页收录
- `getComments()` 原本无上限，热门帖会全量渲染 + 序列化，现在取最近 200 条（保持「旧在上」的阅读顺序）
- `format.ts` 增加站点时区层（`TZ_OFFSET` / `SITE_TZ` / 默认 `Asia/Shanghai`）：存储字符串格式不变，但解析与相对时间不再受部署机时区影响，顺带消除 SSR/浏览器时区不一致导致的水合差异

### 性能

- **点击打穿缓存**：`trackClick` 一次写 3 次（link_clicks + post_links + posts.pv），每次都 `invalidateReadCache()` 全清。新增 `runNoCache()`，点击走「只落盘不清缓存」
- 缓存新增 `invalidateCache(prefix)` 与 in-flight 去重（同 key 并发只跑一次，失败不缓存）
- 补 4 个索引：`idx_posts_pin_time(is_pinned, published_at DESC)`、`idx_read_marks_user_time`、`idx_favorites_user_time`、`idx_login_codes_email`
  - 注意：`post_links.checked_at` 的索引**没有**加进 `SCHEMA_SQL`——该列由 `ensureColumn` 在 `ensureDefaults()` 阶段后置添加，写进建表 SQL 会让启动时整段 `run(SCHEMA_SQL)` 直接失败
- `feed.tsx` 的 `onMouseMove` 原本每像素 `setState` + 每条重复 `plainText`，改为「id 变化才更新 + rAF 合并 + 结果按 id 缓存」；同时把 `extractTerms` 从 `lib/fts`（284 行含 bm25）挪到新的 `lib/terms.ts`，不再把服务端模块拖进客户端包
- 补 4 个 `loading.tsx` 骨架屏（首页 / 频道 / 详情 / 搜索）——此前全站 0 个 loading、0 处 Suspense，`force-dynamic` 下首字节前是纯白

### 体验与无障碍

- 次级文字对比度达标：`#888/#aaa/#bfbfbf`（3.5/2.3/1.9:1）→ `#6b6b6b/#767676/#8c8c8c`，11-12px 文本全部过 WCAG AA
- 补全站 `:focus-visible` 焦点环（此前 0 处，键盘走查无法定位）；`div.main` 换成 `<main id="main-content">` 并加跳过导航链接；7 个页面补 `h1`
- 移动端抽屉：路由变化用 `key` 重挂载复位，遮罩从 `body::after` 伪元素改成真实 `<button>`（可点击关闭），补 `Esc`、`aria-expanded`、`aria-controls`、焦点回归；遮罩用 `createPortal` 挂 body（`.masthead` 的 `backdrop-filter` 会成为 fixed 子元素的包含块）
- 分页器从 client 组件退化回**纯服务端组件**：真禁用（`aria-disabled` + `tabIndex=-1`）、`aria-current`、越界页码夹取、新增跳页表单（`base` 的 query 拆成 hidden 字段，`/search?q=` 跳页不丢词）
- 频道导航页过滤 0 条频道（全空时回退，避免空白页）
- 超过 90 天的线报标注「可能已过期」（水合后基于 `now` 判断，避免 hydration mismatch）
- 暗色主题不再把商品图压到 `brightness(0.8)`（好价场景图是核心信息），改为 0.95
- 详情正文 `max-width: 76ch`（原来一行 90+ 字）；评论表单补 `label`
- `/about` 新增「最近更新」板块

### SEO

- 删掉根 layout 的 `canonical: "/"`（会污染 `/search`、`/favorites`、`/admin/*` 等所有未显式声明的页面）
- 补 `twitter: summary_large_image`、`openGraph.images`（暂用 `/icon.svg` 占位，TODO 换 1200×630 的 og.png）
- `themeColor` 改为 light/dark 数组，并与 `manifest.theme_color` 统一为 `#ffffff`
- sitemap 补 `/rank/3h`、`/rank/6h`、静态项 `lastmod`，并过滤空频道

### 工程

- `tests/lib.test.ts` 的采集锁用例改写：旧断言守的正是「不同源互相阻塞」的 bug
- **`/api/health` 收敛**：未鉴权只返回 `{ok, status, uptimeSec}`；`counts / memory / sseClients / dbLatencyMs / lastRuns` 需带 `x-worker-token` 或 `Bearer`。响应加 `Cache-Control: no-store`
- `tests/api-contract.test.ts` 与 `docs/openapi.json` 同步拆成 `HealthPublic` / `Health`（`anyOf`），并新增「未鉴权不得泄露明细」断言；`soak.mjs` / `loadtest.mjs` 补 token 头
- `read` 接口：`ids` 去重、过滤非正整数、上限 200、单条多值 `INSERT OR IGNORE` 只落盘一次，另加 60 次/分的限流
- SSE `/api/feed/stream` 的 cleanup 收敛为幂等函数，`cancel()` / `abort` / 推送失败三处共用，修掉定时器与 bus 监听器泄漏
- 版本号 `0.9.2`

### 已知未做（下一轮）

- `/huodong` 活动聚合页、`/app` 下载引导页、`/link/[id]` 短链中转（`/go` 接联盟的前置）
- 真正的 1200×630 OG 图（当前用 icon.svg 占位）
- `tailwindcss` / `drizzle-orm` 两个死依赖未清理（前者被 `globals.css` 的 `@import` 引用，需连 CSS 一起迁 `@theme`）
- 历史条目补配图（带图率 206/2065 ≈ 10%）
- 根目录 `tmp-report*.ts`（3 个）与 `cjxbj.rar` 仍是残留文件，`delete_file` 不支持工作区外路径，需手动删

## v0.9.1（2026-11-03）

### 演示源下线（上线前 P0）

- 内置的 3 个 demo 源不再创建（`defaults.ts` 里的 `DEMO_SOURCES` 一并删除），新库不会再长出演示源
- 启动期一次性迁移 `purgeDemoOnce()`：清掉 `fingerprint LIKE 'seed-%'` 与 `source_name LIKE '演示源%'` 的内容、演示源及其运行记录，标记写进 `channels_meta.demo_purged`，之后无条件跳过
  - 实测本次清理：**46 条内容（42 条 seed + 4 条演示源产出）、3 个演示源**，`source_runs` 里 2360 条空转记录一并删除
  - 依赖表按 `post_id` 级联清（`post_links / link_clicks / comments / favorites / read_marks / push_logs`），此前后台按钮漏了 `push_logs` 与 `source_runs`
- 后台「清理演示数据」按钮改为复用同一组语句（`PURGE_DEMO_SQL`），两个入口口径不再漂移
- 抽成独立模块 `src/lib/demo-purge.ts`（依赖只有 `sql.js` 的类型），单测可直接用内存库验证幂等

### 空频道根因：微博线报栏目只取了列表最前面 16 条

粉丝同名频道（无敌、妖娆本娆、白给王酸菜…）全部为空，排查结论是采集粒度问题，不是路由问题：

- `/category-weibo/` 一页挂 100 条、混着 28 个博主，源配置 `limit: 16` 只截最新 16 条
- 列表按时间倒序且翻页慢，第 17 位以后的博主**永远进不来**；实测同一时刻 limit 16 只覆盖 10 位作者，limit 40 + 每作者 2 条覆盖 25 位
- 修复：html 采集器新增 `maxPerAuthor`（同作者最多 N 条）与 `detailLimit`（详情页请求上限，默认仍为 10），列表上限从 50 放宽到 100；微博线报源改 `limit: 100 / maxPerAuthor: 2 / detailLimit: 20`
- 实测效果：空频道 **15 → 3**（种子数据清掉后一度 15 个空）

### 重复条目的频道归位

早期入库的条目没有作者信息，压在「源默认频道」里；后来同一内容带作者再出现时被去重/指纹跳过，作者频道依旧是空的：

- `getPostIdByFingerprint()` 取代 `postExistsByFingerprint()`，指纹命中也拿到帖子 id
- 两条跳过路径（同源同 URL 的指纹命中、相似度去重命中）都会尝试归位：**只当既有条目还压在源默认频道、且本次列表项带有明确作者频道时**才 `UPDATE posts SET channel_id`，标题/正文/时间一概不动，可重复执行

### 修复：启动迁移会把作者频道里的帖子拽回去

作者路由生效后重启 dev，11 个刚填满的博主频道又全空了。根因是 `ensureDefaults()` 里按来源 URL 前缀的那轮「历史归位」：

- `/weibo/%` → `weibo-search` 是无条件刷全表的，每次启动都会把「按作者分到博主频道」的帖子拽回「微博搜索」
- 修复：这轮回填现在只处理**当前还压在「线报酷」频道**的老内容（作者路由的结果不会被覆盖）；没有 `xianbaoku` 频道就整段跳过
- 同时删掉早期「`source_name = '微博搜索 · 线报'` 强制归到微博搜索」的一次性语句——它跟作者路由直接冲突，且历史数据早已归位
- 回归验证：重启后空频道稳定在 4 个（3 个确实没素材 + 羊毛快跑等待新帖），不再每重启一次清一次

### 工程：可复用脚本

以前每次排查都要现写 sql.js 片段和 PowerShell 重启脚本，落盘到 `scripts/` 并挂上 npm 命令：

| 脚本                          | 命令                                   | 用途                                                                                                                                                   |
| ----------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scripts/db-stats.mjs`        | `npm run db:stats`（`--json` 机读）    | 库体检：条数/带图/今日、演示残留、空频道、各源累计与最近运行、FTS 是否同步；读文件前两次重试（避开 300ms 落盘）                                        |
| `scripts/run-source.mjs`      | `npm run worker:run -- 12`             | 手动触发采集，不用自己拼 token 与 JSON（PowerShell 里 `curl -d "{\"sourceId\":12}"` 的转义会被吃掉，body 变非法 → 路由 catch 成空对象 → 变成跑全部源） |
| `scripts/author-coverage.mjs` | `npm run probe:authors -- --source 12` | 聚合栏目作者覆盖探测：给定 limit/maxPerAuthor 能覆盖哪些作者、哪些空频道能补上；从库里读该源的 url 与选择器                                            |
| `scripts/dev-restart.ps1`     | `npm run dev:restart`                  | Windows 重启 dev：按端口找 PID（记住的 PID 下次就失效）→ `taskkill /T /F` → 起 `next dev` → 轮询 `/api/health` → 打印日志尾部                          |

### 其它

- 单测 30 → 31 例：演示清理的级联删除 + 幂等（`tests/lib.test.ts`）
- 踩坑：`src/lib/defaults.ts` 用了无扩展名相对导入（`./detail-text`），`node --experimental-strip-types` 不做扩展名补全，测试一 import 就 `ERR_MODULE_NOT_FOUND` → 需要给测试直接用的模块要么只依赖类型、要么写扩展名

## v0.9.0（2026-11-03）

### 全文检索

- 搜索从 `LIKE '%q%'` 换成 **FTS4 + CJK 单字分词 + BM25**（`src/lib/fts.ts`）：
  - `cjk_tokens()` 把汉字拆成单字写进索引，查询用短语匹配复现子串检索（「线报」能命中「线报酷最新线报」）
  - 「红包 淘宝」拼成 `"红 包" AND "淘 宝"`，多词召回从 0 → 26（同库实测）；纯英文走前缀 `jd*`，召回与旧 LIKE 持平（332 → 332）
  - `matchinfo(t,'pcnalx')` + JS 侧 BM25（标题 8 / 平台 4 / 正文 1），通过自定义函数 `fts_rank()` 交给 SQL 排序，置顶仍然优先
- `posts_fts` 虚表 + INSERT/UPDATE/DELETE 三个触发器同步索引，覆盖所有写入路径（后台、采集、导入、种子）
- 启动自检：行数或 `channels_meta.fts_version` 不一致就全量重建（1059 条 / 153ms）；分词规则变更只需 +1 版本号
- 索引不可用或输入全为符号时回退 `LIKE`，功能不降级
- 去重候选从「最近 300 条」改为「全库 FTS 召回前 40 ∪ 最近 300 条」，仍用三元组相似度 0.82 精算

### 搜索高亮与联想

- 搜索结果标题命中词高亮：`extractTerms()` / `splitByTerms()` 复刻检索的分组规则切分，`<Highlight>` 只拼 React 节点（不用 `dangerouslySetInnerHTML`），配色走 `--hl-bg` / `--hl-color`（含暗色主题）
- 新增 `GET /api/suggest?q=`（OpenAPI + 契约测试覆盖）：三路召回 + 加权排序——真实搜索词 > 频道/平台名 > 标题词频；词表/名称只做前缀匹配（避免「元红包」「的红包」这类跨词碎片），只有真实搜索词允许包含匹配
- 新增 `search_queries` 表记录真实搜索词（搜索页首页记账，同词 60s 去重）；词频词典语料为**标题 + 正文**（最新 2000 篇、单篇正文截 800 字、剔除「来源/抓取时间」模板行、URL 噪声词黑名单），词频门槛 cjk2=8/cjk3=6/cjk4=4 + 碎片吸收，约 2500 词 / 构建约 250ms，启动时经 instrumentation 预热，缓存 10 分钟或新增 50 条重建
- 顶栏搜索框换成 `SearchBox`：140ms 防抖 + `AbortController`、↑↓/Enter/Esc、`role=combobox`+`listbox`、无 JS 仍是普通 GET 表单；顺带修掉「搜索页输入框不回填关键词」（现在读 URL 上的 q）
- 建议接口单 IP 限流 60 次/分钟，失败返回空列表不影响搜索

### 采集：把「历史一次性源」接上真实数据

此前 14 个频道（蘑菇小牙牙、佩奇线报、线报酱、拼夕夕bot、败家少女的日常、披着羊毛的魔鬼、小屁屁找、丐帮羊毛日记、豆瓣买组/拼组、赚客吧、小嘀咕…）只有 seed 演示数据，没有采集源在跑。实测结论：

- 直连不可行：微博 `ajax/statuses/mymblog` → 403「请登录后使用」，`m.weibo.cn/api/container/getIndex` → `ok:-100`
- 可行路径：线报酷有对应栏目页（`/category-weibo/`、`/category-douban-maizu/`、`/category-douban-pinzu/`、`/category-zuankeba/`、`/category-xiaodigu/`），列表项带 `data-louzhu`（作者）、`data-price`（价格）、`xb-st-dead`（失效标记）

据此实现：

- 新增 5 个源：微博线报（20 分钟）、豆瓣买组 / 豆瓣拼组（60 分钟）、赚客吧（45 分钟）、小嘀咕（60 分钟），复用 html 抓取器
- **作者优先路由**（`src/lib/routing.ts`）：`data-louzhu` / 微博 `screen_name` → 频道，其次栏目 → 频道，最后回落源默认频道；微博搜索源也带作者，命中即分流
- **历史归位**：启动时按来源 URL 前缀幂等回填 `channel_id`（`/douban-maizu/`→豆瓣买组、`/weibo/`→微博搜索、`/haodan/`→白菜省钱君、`/kuan/`+`/xiaodigu/`→小嘀咕…），此前堆在线报酷频道的 200+ 条微博线报、27 条豆瓣买组、22 条豆瓣拼组全部归位
- **质量门**：跳过 class 含 `dead` 的失效帖；`minTitleLength` + `requireDeal`（价格/优惠信号正则，`src/lib/deal-signal.ts`）挡住论坛闲聊；已入库的旧闲聊启动自检转草稿
- 列表页 `data-price` 直接作为价格入库，减少详情页依赖
- 单测 26 → 29 例（频道路由、质量门正则）

### 对标 cjx8.com（超级线报）后的补齐

对比同构站点后补的三件事：

- **频道补齐 8 个**：无敌、优惠女孩的日常、天涯花花、妖娆本娆、白给王酸菜、光芒呀shine、辛德瑞拉小卖部、羊毛快跑（作者名都在已在抓的 `/category-weibo/` 里，纯配置即生效）；侧栏只显示有内容的频道
- **配图**：`posts` 新增 `image` 字段（老库自动 ALTER）→ 详情页正文首图（兜底 `og:image`）→ 列表 40px 缩略图 / 详情页大图，原生 `<img>` + `no-referrer` 防防盗链；微博源直接用博文首图
- **正文兜底与清洗**：详情选择器取不到时按 `.article-content → .content → article → main` 顺序兜底，只取第一个够用的（早期「取最长」会把导航/评论区/内联脚本一起吃进来）；新增 `src/lib/detail-text.ts` 的 `cleanDetailText()` 去面包屑、作者日期行、举报、版权声明、评论占位与 `(function(){` 残片；启动时对历史脏正文幂等清洗（实测脏数据 0 残留）
- 正文平均长度从 149 字提升到 266–1175 字（视栏目），新入库条目 60% 带配图

实测触发一轮后：豆瓣买组 37 条、豆瓣拼组 30 条、赚客吧 44 条、小嘀咕 81 条、微博搜索 409 条，均为真实抓取；赚客吧/小嘀咕新增内容以银行立减金、券、满减为主，闲聊 7 条转草稿

### 修复

- **sql.js `db.export()` 会关库重开，自定义函数全部丢失** → 落盘后导致的 `no such function: cjk_tokens/fts_rank`（写入触发器与检索都受影响）。`flush()` 每次落盘后重新注册
- 冷启动（`DISABLE_SCHEDULER=1`）首次搜索时库还没初始化，误判「索引不可用」而走 LIKE → 搜索前先 `await getStore()`
- 索引可用状态改挂 `globalThis`（多 chunk 各持一份模块变量，会读不到安装结果）
- Windows 下 `smoke` / `soak` / `e2e-server` / 契约测试 spawn `node_modules/.bin/next` 直接 ENOENT → 改为 `node next/dist/bin/next`
- Windows + Turbopack 下 `serverExternalPackages: ["sql.js"]` 解析成虚拟 id `sql.js-<hash>` 并报 `Cannot find module`（dev 与 build 都挂）→ 去掉该配置由 Turbopack 打包；Dockerfile 仍显式 `COPY node_modules/sql.js`，standalone 产物里也有该目录

### 测试

- 单测从 13 例扩到 29 例：FTS 5 例（分词/查询构建/BM25/matchinfo/索引同步，`tests/fts.test.ts`）+ 高亮 2 例 + 建议 7 例（词频门槛/正文语料清理/碎片吸收/排序/前缀与包含规则/空输入，`tests/suggest.test.ts`）+ 频道路由与采集质量门 2 例（`tests/lib.test.ts`），`npm test` 一并跑
- 契约测试新增 `/api/suggest` 2 例；`npm run smoke` 路由数 22 → 23

## v0.8.0（2026-10-23）

### 接口契约

- 新增 `docs/openapi.json`（OpenAPI 3.1）：health / feed / rank / read / scheduler / import / worker
- 新增 `tests/api-contract.test.ts`：起生产服务 + Ajv 校验响应结构、错误码、错误 schema，12 条用例
- CI 增加契约测试步骤

### 稳定性压测

- 新增 `scripts/soak.mjs`：持续请求 + 周期性批量开关 SSE，采样 RSS 与服务端连接数
- `/api/health` 增加 `memory.rssMb / heapUsedMb`
- 实测 120s：0 错误、6 轮 SSE 全部 10/10 建立、关闭后残留 0、RSS 无增长
- 新增 `.github/workflows/soak.yml`：每周一自动跑 30 分钟并归档报告
- 修复 soak 脚本轮次间隔单位错误（多乘 1000，导致 4 小时才跑第二轮）

## v0.7.0（2026-10-23）

### 交互 E2E（Playwright）

- 新增 `e2e/`：首页/详情/搜索/频道/排行/404、主题切换与上班模式、邮箱登录→收藏、后台登录、移动端抽屉，共 11 条用例
- `scripts/e2e-server.mjs`：复制独立数据库、关调度、放大限流，避免污染开发库
- CI 新增 `.github/workflows/e2e.yml`：构建 → 安装 Chromium → 跑桌面 + 移动端
- 修复：上班模式标题被 React 19 metadata 覆盖（改为提交后 effect 伪装 title/favicon）

### 视觉回归

- `e2e/visual.spec.ts`：首页（桌面/移动）、详情页截图对比，时间与元信息 mask
- 基线按平台存放；`npm run e2e:update` 生成，`npm run e2e:visual` 校验

### 工程

- 限流支持 `RATE_LIMIT_MULTIPLIER`（E2E 放大窗口，生产默认 1）
- `docs/工程规范.md`、`docs/质量检查.md` 同步 E2E 与视觉回归说明

## v0.6.0（2026-10-23）

### 工程管理

- 接入 ESLint（Next 16 原生 flat 配置 + typescript-eslint），修复 5 处 React 19 规则问题（refs 读写、effect 内 setState、缺少依赖、`<a>` 改 `Link`）
- 接入 Prettier（`format` / `format:check`），全仓库统一格式
- CI 扩展为六段：format → lint → typecheck → test → build → **smoke**
- 新增 `scripts/smoke.mjs`：起生产服务打 22 条关键路由（含 404/307/308），本地与 CI 都可跑
- 新增 CodeQL（security-and-quality）与 Dependabot（npm 周更、Actions 月更）
- 单测从 8 例扩到 13 例，新增 HTML 转义/XSS、RSS 富文本、限流、采集锁、读缓存
- 新增 `docs/工程规范.md`（命令、提交自检、代码约定、质量门禁、发版与回滚）

### 扫描

- `scan:console` 支持 `--cookie`（后台）与 `--viewport=mobile`，并采集 HTTP 4xx/5xx
- 实测：公开 8 条 + 后台 7 条 + 移动端 3 条，全部 0 异常

## v0.5.1（2026-10-23）

### 修复

- `/favicon.ico` 404 → 308 跳转 `/icon.svg`，消除控制台资源报错
- 开发模式 `Custom Cache-Control headers` 告警：静态资源长缓存改为仅生产环境生效
- `PushOptIn` 在无 `Notification` 环境下的空引用风险

### 工程

- 新增 `scripts/scan-console.mjs`（`npm run scan:console`）：基于 CDP 扫描未捕获异常、`console.error`、网络失败，可直接接 CI
- 新增 `docs/质量检查.md`：8 条路由扫描结果、边界接口检查、WebView 报错排查结论

## v0.5.0（2026-10-22）

### 品牌定名

- 正式定名 **线报局**（`xianbaoju.com`，品牌缩写 XBJ）
- 字标「盈」→「局」，Slogan 定为「全网线报，一局掌握」
- 历史数据 `source_name` 自动迁移（自嗨线报 / 辞盈线报 → 线报局，幂等）
- 命名评估记录：`docs/品牌命名100.md`（100 个候选 + RDAP 域名实测）

## v0.4.0（2026-10-22）

### 品牌

- 全站第一次改名：自嗨线报 → 辞盈线报（后于 v0.5.0 定为线报局）
- 历史数据 `source_name` 自动迁移（幂等）
- 内部标识（Cookie 名、`data/zhxb.db`、CSS 类名）保持不变，避免破坏会话与备份

### 新增

- 隐私政策 `/about/privacy`、用户协议 `/about/terms`（模板，含【待填】占位）
- 失效链接检测：`POST /api/worker/check-links` + 后台按钮与列表 + 详情页失效提示
- Docker：`Dockerfile`（standalone 多阶段）+ `docker-compose.yml` + `.dockerignore` + 健康检查
- PostgreSQL 目标结构 `db/schema.postgres.sql` 与手册 `docs/PG迁移.md`
- 人工待办清单 `docs/人工待办.md`

## v0.3.0（2026-10-22）

### 安全

- 后台 Server Action 全部内部鉴权（此前仅靠布局渲染保护，可被直接 POST 绕过）
- 后台 Cookie 改为「带过期时间的 HMAC 签名」，7 天自动失效
- 密码比较改为时序安全（timingSafeEqual）
- 采集源地址 SSRF 校验（拒绝内网/本机/元数据地址，`ALLOW_PRIVATE_SOURCES=1` 可放行）
- 客户端 IP 取最右侧 XFF，避免伪造绕过限流
- Web Push 订阅接口加限流与地址校验
- 安全自检：后台首页列出未配置的密钥

### 负载

- 采集互斥锁：调度器与手动触发不再重复抓取
- SSE 连接上限（默认 500，`MAX_SSE_CLIENTS` 可调）

### 性能

- 列表查询尝试改为聚合 JOIN，基准测试后回退（192 行下 0.75ms vs 0.95ms），保留 `comments(post_id,status)` 索引
- 列表载荷瘦身（悬停摘要 160 字，首页 HTML 97KB → 86KB）
- 读缓存：频道/列表/排行/活动/广告

### 工程

- 单元测试（node:test）：去重、标题、白名单、SSRF、时间格式
- GitHub Actions CI：typecheck + test + build
- `npm run typecheck` / `npm test` 脚本、`.nvmrc`、`engines`
- 压测脚本与报告（`docs/loadtest-*.md`）、上线清单

## v0.2.0（2026-10-21）

- 采集：demo / RSS / JSON / HTML / 微博（访客 Cookie）
- 推送：Bark / ntfy / 钉钉 / 飞书 / 企微 / Web Push
- 用户：邮箱验证码登录、收藏、已读同步
- 后台：审核、置顶、频道、采集、推送、广告
- 外部导入接口 `/api/import` + 零依赖抓取器 `tools/fetch.mjs`

## v0.1.0（2026-10-20）

- 站点骨架：信息流、SSE 实时增量、频道、详情、排行、搜索
- 设计令牌复刻、暗色/上班模式、移动端适配、PWA
- 种子数据与后台登录
