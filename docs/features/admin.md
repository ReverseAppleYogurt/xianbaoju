# 后台（`/admin`）

## 入口

- 登录：`src/app/admin/login/page.tsx` → `loginAction`（`src/app/admin/actions.ts:79`）
- 受保护布局：`src/app/admin/(protected)/layout.tsx`（渲染层 `isAdmin` 校验 + `logoutAction`）
- 页面：`(protected)/page.tsx`（仪表盘 + 帖子管理）、`activities/`、`ads/`、`analytics/`、`auto-review/`、`channels/`、`comments/`、`feedback/`、`orders/`、`push/`、`sources/`、`sources/debug/`
- Action 集中定义：`src/app/admin/actions.ts`（唯一写入口）
- 鉴权：`src/lib/guard.ts`（`requireAdmin` `:10-12`、`requireAdminAction` `:22-53`）；IP 闸门 `src/lib/admin-gate.ts`（`adminGateBlocks`，调用点 `src/proxy.ts`）；会话 `src/lib/admin-session.ts`

## 命令

```bash
npm run dev:restart                  # 后台改动后用这个，不要 next build
npm test -- tests/admin-gate.test.ts tests/admin-session.test.ts tests/password.test.ts
```

生产入口不对外宣传：侧栏无「后台管理」链接，`/admin` 直访 307 到登录页，并带 `X-Robots-Tag` 抑制收录。

## 不变量（改动前必读）

1. **所有写操作必须过 `requireAdminAction`**（同源 Origin 校验 `:30-38`、`Sec-Fetch-Site` `:40-43`、审计日志 `:45-52`）。新增 Server Action 时忘加 = 越权。
2. **两个开关语义不同，不能互相替代**：`ADMIN_GATE_ENABLED` 只控制 `/admin*` 的 HTTP 闸门；未设置时沿用旧行为（`ADMIN_ALLOWED_IPS` 有有效条目才启用），显式 `off/0/false/none` 时即使白名单有值也放行，显式 `on/1/true/yes` 但白名单为空或无合法条目时全部阻断。`ADMIN_ALLOWED_IPS` 仍用于管理员来源的统计/点击排除；关闭闸门不要清空白名单，否则管理员访问会污染统计。白名单本身的失败方向仍是「配置写错则全阻断」，不要为了「先能进」放宽成默认放行。
3. **`ADMIN_SESSION_EPOCH` 是全局吊销开关**：它参与 HMAC 输入（`admin-session.ts:40-45`），改值即让所有既有会话失效。轮换口令时要一起提。
4. **Cookie 名 `zh_admin`，绝对寿命默认 24h**（`ADMIN_SESSION_MAX_HOURS`，`:16-19`），HttpOnly + SameSite=Lax，生产加 Secure（跟随 `X-Forwarded-Proto`）。
5. **登录限流双桶**：全站 20 次/10 分钟（无条件）+ 真实 IP 8 次/10 分钟（`src/lib/login-limits.ts:40-44`）。只保留一个桶等于给爆破留缝。
6. 后台管理的实体是固定集合：activities / ads / channels / comments / push / sources / feedback / posts（帖子入口在仪表盘），**没有** post_links 管理页。活动管理在 `/admin/activities`（2026-12-10 新增）：可新增活动、上架/下架、切换「官方」标记；官方标记只影响 `/huodong` 的「官方」筛选与标签，不改平台分类。活动页前台口径见 `docs/features/huodong.md`。
7. 广告位只能新增与启停，不能编辑 URL（`addAdAction` `:456`、`toggleAdAction` `:476`），且只展示 1 条。
8. 活动新增（`addActivityAction`）的写入校验必须与前台渲染同一口径：`key` 过 `isSafeSlug`、`title`/`content` 过 `findContentProblem`、`url` 过 `safeExternalHref`（非 http(s) 一律拒绝）、`color` 过 `isSafeColor`（非法回退 `#1677ff`）、`start_at`/`end_at` 必须是 `YYYY-MM-DD HH:MM:SS` 且开始早于结束；重复 key 走 `?error=duplicate`，其余非法走 `?error=invalid`。成功后同时 revalidate `/admin/activities` 与 `/huodong`。

## 统计维度（2026-11-23）

- `/admin/analytics` 除 PV/UV/来源/频道TOP/停留TOP 外，新增四块只读面板：今日设备分布、今日地域分布（国内省市 / 境外国家，回退粗分大区）、近 5 分钟在线 IP TOP10（新事件完整 IP，老事件回退脱敏段）、近 7 天重复登录 IP 段 TOP10。地域面板已升级为内联 SVG 地图（`src/components/admin-region-map.tsx`）：按钮/滚轮缩放、拖拽平移、悬停/点击单点显示浏览量 PV，原文字柱状明细收进 `<details>` 保留可访问性；坐标与聚合纯函数在 `src/lib/geo-map-data.ts`，零新增依赖、零外部 GeoJSON，SSR 只渲染 viewBox，浏览器 API 仅在 effect/事件回调使用。
- 维度值来自 `src/lib/stat-dimensions.ts`（纯函数：设备大类、大区兜底、脱敏 IP）与 `src/lib/geoip.ts`（Node-only 离线双栈库）：`classifyDevice(ua)` 归手机/平板/桌面/其他；`lookupProvinceCity(ip)` 用 ip2region v4+v6 xdb（零网络请求）解析——国内返回「省|市」、境外返回中文国家名（内置高频映射，未命中回退英文原文）、保留段/非法返回空串，失败回退 `classifyRegion()` 大区；`maskIpLabel(ip)` 只留 IPv4 前三段 / IPv6 前两组。
- 隐私基线（2026-12-03 更新）：stat_events 存粗分/省市/国家文本，**完整来源 IP 只落 `ip_full` 一列**（用户授权，供后台安全审计与来源定位，仅后台可见，随明细保留 180 天）；完整 IP 由 `recordStat(event, ip)` 第二参数写入，仍不进事件对象/日志，完整 UA / referer 也绝不落库。脱敏 `ip_label` 仍保留。`device/region/ip_label` 三列由 migrations v11 为老库补齐，`ip_full` 由 v33 补齐；索引必须在 `POST_DEFAULTS_INDEX_SQL`（迁移后）建，不能写进 `SCHEMA_SQL`，`ip_full` 不建索引。
- 完整 IP 后台可读（2026-12-03）：`statDimensions().onlineIps` / `statSecurity().ips` / 新增的 `statClickIps()` 每行返回 `{ label, ip, segment, address, hits[, visitors] }`：`label` 新事件为完整 IP、老事件（`ip_full=''`）回退为 `ip_label` 脱敏段，`ip` 为 `ip_full`（老数据空串），`segment` 为 `ip_label`，`address` 为 `region` 原文。聚合键统一用 `CASE WHEN ip_full <> '' THEN ip_full ELSE ip_label END`，同一网段下的不同主机不再被合并成一行；窗口与过滤保持原口径（在线近 5 分钟、安全近 24h `kind='sec'`、点击今日且 `ip_label<>''`），三者均排除 `path='/admin/login'`、`LIMIT 10`。地址粒度沿用现有 GeoIP：PV 省/市或国家，click/sec 只到大区，不接外部数据源。完整 IP 仅后台可见、保留 180 天，不到前台、不进日志、不进日汇总。
- GeoIP 单例挂 globalThis（首次双库 open 约 60-95ms，查询 4μs/次），xdb 缺失/损坏返回空并回退大区；`closeStore()` 调 `closeGeo()` 清句柄。Docker runner 双库都 COPY（v4 10.6MB / v6 35.5MB），docker.yml 断言两库都在；非 Docker 部署可用 `GEOIP_XDB_PATH` / `GEOIP_XDB_V6_PATH` 覆盖，缺 v6 时降级为仅 v4（IPv6 归空）。境外国名在面板原样展示（无 `|` 分隔符），国内「省|市」才做短格式。
- 登录事件 `kind='login'` 由 `recordLoginStat()` 在四处站点登录/注册成功路径写入（`path='/login'`，常量 `VISITOR_LOGIN_PATH`）：`src/app/(site)/login/actions.ts` 三处账号登录/注册 + `src/app/api/auth/[provider]/callback/route.ts` 的 OAuth 回调成功路径，用于重复登录画像与登录时段分布；KINDS 白名单已含该值。后台 `loginAction`（`src/app/admin/actions.ts`）只写审计日志与会话，不调用 `recordLoginStat()`；为防未来误接，重复登录 IP 段 / 登录时段 / 在线 IP 段三条查询统一排除 `path='/admin/login'`（`ADMIN_LOGIN_PATH`），早期空 path 行仍按原口径计入。统计查询失败一律返回零值，不让后台 500。
- 时段面板与平铺排版（2027-01-01）：「登录时段分布（近 7 天）」面板搬到 `/admin/analytics` 页面最底（趋势区块之后）；紧随其旁新增「非用户登录时段点击统计（近 7 天）」面板，数据来自 `statClickHours()`（`src/lib/stat.ts`，`kind='click'` 按 `substr(created_at,12,2)` 聚合、24 桶补零，与 `statLoginHours` 同窗口同兜底口径，转链 click 恒为公网访客行为、无需排除后台登录路径），每行标注该小时是否「无登录」（0 次登录/注册成功事件）——凌晨高点击且无登录是自动化点击的可疑信号。全部统计面板包进 `.analytics-grid` 两列网格（`src/app/globals.css`，≤1000px 回落单列），来源分布/今日地域分布/停留质量与退出页等整行面板加 `.analytics-span-2`；趋势 `TrendSection` 保持整行内联样式。排版契约由 `tests/analytics-layout.test.ts` 守护（登录面板必须在趋势之后、新面板与 `statClickHours` 数据链、网格与 span-2 均存在），`tests/stat.test.ts` 增加 `statClickHours` 逐小时聚合往返用例。
- 口径边界：在线 IP 段面板仍沿用既有宽口径（所有带 `ip_label` 的事件，含 sec/crawler/login），只额外排除后台登录路径；地域地图读取 `statDimensions().regions`，该查询只统计 `kind='pageview'`，不复用在线 IP 宽口径。

### 统计来源 IP 排除与转链点击标注（2026-12-02）

- **全量统计来源 IP 排除**：所有 kind（`pageview` / `click` / `crawler` / `sec` / `dwell` / `ui_click` / `login`）统一在 `src/lib/stat.ts` 的 `recordStat(event, ip)` 唯一入口排除，复用 `isExcludedStatIp(ip, process.env.ADMIN_ALLOWED_IPS)`（`src/lib/stat-collect.ts`）；判定函数复用 `admin-gate.ts` 的 `parseAdminAllowList`：本机/私网/回环/链路本地（`isLocalIp`，`stat-dimensions.ts` 已导出）恒排除，其余来源走 `ADMIN_ALLOWED_IPS` 的精确 IP（含 IPv6，大小写不敏感）与 IPv4 CIDR。所有调用点必须传完整 IP 作第二参数，漏传会让排除静默失效；完整 IP 除用于统一排除判定外，还会落 `stat_events.ip_full`（仅后台审计可见、保留 180 天），不进事件对象或日志。
- **配置依赖（不是代码缺陷）**：`ADMIN_ALLOWED_IPS` 为空 / `off` / 无合法条目时 `enabled=false`，白名单段不生效，只排本机与内网；此时 admin 的物理地址仍会计入统计。CIDR 的 `bits=0` 显式按 `mask=0` 处理（JS 里 `0xffffffff << 32` 等价 `<< 0`，掩码会变成全 1，不单列会让 `0.0.0.0/0` 只命中网络地址本身、反而漏掉真实的 admin IP）。
- **统计排除与 HTTP 闸门解耦（2026-12-08）**：统计只读 `ADMIN_ALLOWED_IPS`，与 `ADMIN_GATE_ENABLED` 无关。需要公网可访问后台但仍排除管理员流量时，保留白名单并设 `ADMIN_GATE_ENABLED=off`；只设 `ADMIN_ALLOWED_IPS=off` 会让后台完全失去网络收敛，同时管理员访问也不再被统计排除。
- **调用点约束**：新增任何 `recordStat()` 调用都必须传完整 IP 作第二参数，并覆盖该 kind 的所有写入路径（`proxy.ts` / `api/events` / `trackClick()` / 登录事件等）；此前 crawler / click 在单个调用点漏排的边界已由 `recordStat()` 唯一出口统一消除，不要在特定分支旁路补判定来替代这个唯一出口，也不要把完整 IP 写进事件对象（业务计数同口径排除见下一条）。`tests/test-import-contract.test.ts` 扫描 `src/**` 全部 `recordStat(` 调用并断言第二参数存在，漏传这边会红。
- **已按用户确认收口（2026-12-03）**：`src/lib/queries.ts` 的 `trackClick()` 在三处业务写入（`link_clicks` / `post_links.clicks` / `posts.pv`）前复用 `isExcludedStatIp(meta?.ip ?? "", process.env.ADMIN_ALLOWED_IPS)` 早退，命中本机/私网或 admin 白名单来源时三处写入与 `recordStat` 均不执行；前台点击数/热榜现与访客数据统计同口径排除，历史累计值不回滚，改前基线快照见 `artifacts/click-counters-before-01f75f2.json`。历史累计值不回滚，但后台累计点击卡片与详情页转链次数已改用干净口径（历史值另以小字展示）；热榜排序改用 clean 窗口与 `pv_clean`，历史行不参与主展示与 score。`recordStat` 仍是所有 `stat_events` 的唯一写入口，完整 IP 仍只作为第二参数传给它，不进事件对象或日志；无 IP / 公网非 admin IP 行为不变。
- **转链点击标注**：地图新增 `clickRows` 可选 prop（`src/components/admin-region-map.tsx`，不传时转链点击相关渲染与文案与旧版完全一致；轮廓精细化是独立改动，对所有调用方生效），数据来自独立查询 `statRegionClicks()`（`src/lib/stat.ts`）：同今日窗口只按 `kind='click'` 聚合，`region=''` 归 `unknown`；生产 click 的 `target_type` 恒为 `'post'`，**不要**按 `target_type='link'` 过滤（会得 0 行）。click 的 `region` 只有 `classifyRegion` 的大区枚举，PV 才是省市级——文字明细标题写明「按大区粗分；与 PV 的省市口径不同」，地图图例只标注「转链点击（数字徽标）」，避免两个粒度被读成同一口径。徽标以 click 自身落点为锚（`planClickBadges()`，`src/lib/geo-map-data.ts`），**不能**按 PV 点的 key 过滤 click：GeoIP 可用时 PV 是省市 key、click 是大区 `coarse:*` key，两套命名空间无交集，按 PV 点过滤会让标注在生产上恒不渲染（有交叉粒度纯函数测试守护）。查询失败 `warn` 后返回 `[]`，不让后台整体 500。

### UA 清单与 60s 行为窗口降噪（2026-12-21）

- **双通道采集/排除**（`src/lib/stat-collect.ts` + `src/proxy.ts` 的 `collectPageview`）：① 精确 UA 清单 `CRAWLER_UA_RE`（在既有搜索引擎/AI 引用爬虫之上补齐 `CCBot`、`meta-externalagent`、`Amazonbot`、`YouBot`、`cohere-ai`、`anthropic-ai`、`Google-Extended`、`ElevenlabsCrawler`、`SERankingBacklinksBot` 与 `KeenableBot` 品牌），命中后写 `crawler` 事件、`source=crawlerBrand(ua)`，每 IP 120/min 节流；只按精确子串，禁止泛匹配 `/bot|crawler/i`（会误伤 `Mozilla/5.0 (compatible; MyBot curl/7.88.1)` 等既有假样本）。`isCrawlerUserAgent(ua) ⇒ crawlerBrand(ua) !== ""` 由测试逐 token 守护。② 60s 行为窗口 `checkPvBehaviorBurst(visitorKey, pathname)`，位于 `isExcludedStatIp` 之后、pageview `void recordStat(` 之前；按派生 `visitor_key` 统计窗口内不同真实 path 数，达阈值即早退、不增长 PV/UV，写 `kind='crawler'`、`sourceType='crawler'`、`source='Bot-Profile'`、`visitorKey=''` 旁路事件（`rateLimit('pv-bot:' + ip, 120, 60_000)` 节流，完整 IP 仅作 `recordStat` 第二参数），状态挂 `globalThis.__zhxbPvBehavior` 且由 `closeStore()` 清零。
- **阈值与环境变量**（独立于 `RATE_LIMIT_MULTIPLIER`，压测放大不会放宽本判定）：`PV_BEHAVIOR_MODE=off|observe|enforce`（默认 `enforce`，非法值回落 `enforce`）、`PV_BEHAVIOR_MAX_DISTINCT_PATHS`（默认 `20`，最小 `2`）、`PV_BEHAVIOR_WINDOW_MS`（默认 `60000`，最小 `1000`）、`PV_BEHAVIOR_MAP_CAP`（默认 `10000`，最小 `100`）。非法/非安全整数回退默认值；`off` 直接放行且不分配状态，`observe` 只更新窗口不旁路，`enforce` 才旁路。`evaluatePvBehaviorWindow` 注入 `nowMs` 纯函数判定（先按 `now - at < windowMs` 过滤过期项，再算不同 path 数），窗口边界由单测覆盖。
- **口径边界**：`crawler` 与 `Bot-Profile` 旁路均不进 `stat_daily`，不改 `stat.ts`、robots 放行策略与 `seo-geo.ts`；PV 侧窗口不触碰点击计数，点击侧另有独立的真人判定与行为窗口（见下节）。

### 真人 PV 宽窗口与今日真人 UV（2026-12-24，v46/v47）

- **口径**：`stat_events.is_clean`（migrations v46 单列单迁移 + 单列 guard，与 v34/v35/v36 一样不写进 `SCHEMA_SQL`、新库也由该迁移补列；v46 补列时历史行默认 `0`，随后由 v47 一次性回填为 `1`（视为既有口径真人，不改已发布 v46；实测上线瞬间 4681 UV 只显示 11 后修复））只由 `collectPageview()` 在 `checkPvBehaviorBurst` 之后、pageview `recordStat` 之前算出的 `const human = checkPvHumanWindow(visitorKey, pathname).human` 写入（`isClean: human`，`recordStat` 仅当 `isClean === false` 写 `0`，其余缺省 `1`）。后台「今日 PV / 今日 UV / 近 5 分钟在线」口径不变；`/admin` 与 `/admin/analytics` 在「今日 UV」卡片后新增「今日真人 UV（已排除爬虫/异常）」，取自 `statOverview().todayUvClean`，即同日窗口 `kind='pageview' AND is_clean=1` 的 `COUNT(DISTINCT visitor_key)`；查询异常兜底 `0`。
- **10 分钟真人宽窗口与环境变量**（独立于 `PV_BEHAVIOR_*` / `CLICK_BEHAVIOR_*` 与 `RATE_LIMIT_MULTIPLIER`）：`PV_HUMAN_MODE=off|observe|enforce`（默认 `enforce`，非法值回落 `enforce`）、`PV_HUMAN_MAX_DISTINCT_PATHS`（默认 `40`，最小 `2`）、`PV_HUMAN_WINDOW_MS`（默认 `600000`，最小 `1000`）、`PV_HUMAN_MAP_CAP`（默认 `10000`，最小 `100`）；非法/非安全整数回退默认值。`off` 直接判真人且不分配 `globalThis.__zhxbPvHuman` 状态，`observe` 只更新状态不判异常，`enforce` 命中才判 `human=false`。纯函数 `evaluatePvHumanWindow(state, { path, nowMs, windowMs, maxDistinctPaths })` 注入 `nowMs`、先按 `nowMs - at < windowMs` 过滤过期项再按不同 path 计数（`>= maxDistinctPaths` 判 `human=false`），`next.entries` 限长 `maxDistinctPaths*4`；状态按派生 `visitor_key` 挂 `globalThis.__zhxbPvHuman`，按窗口清过期桶 + 访问序 LRU 淘汰且保留当前 key，由 `closeStore()` 清零。
- **已知取舍**：宽窗口只影响展示口径、不旁路请求，v47 回填 v46 存量行且只在首次升级执行一次；共享 NAT 下 10 分钟浏览 >40 个不同页面可能误伤今日真人 UV，可设 `PV_HUMAN_MODE=observe` 观测再调阈值，或设 `off` 关闭。统计降噪不是安全边界，换 IP 或慢速抓取仍可绕过。
- **今日真人 UV 统计侧降噪（2026-12-29，不改 v46/v47 口径与访问层）**：生产实证「今日 UV 9938 / 今日真人 UV 9938」完全相等是结构性恒等——`statOverviewInner` 旧 SQL 的 `uv_clean = COUNT(DISTINCT CASE WHEN is_clean=1 THEN visitor_key END)` 是「任一 clean 即计入」，而 `checkPvHumanWindow` 从 0 累计，每个新 visitor 前 40 个不同 path 必写 `is_clean=1`，同一 visitor 混有 `1/0` 时仍被计入。新增 `humanUvCleanConfig()` 与 enforce 模式 CTE 查询（仍用 `[dayStart, dayEndExclusive)` 命中 `idx_stat_events_created`），`todayPv` / `todayUv` / `online` / `sources` / `channels` / `posts` 与返回结构完全不变，异常仍兜底 `todayUvClean=0`。
- **四重排除判据（enforce）**：当日该 `visitor_key` ① 无任何 `is_clean=0` 的 pageview（day-level sticky 排除）；② pageview 数 `< PV_HUMAN_MAX_DAILY_PAGES`（单日高频自动化）；③ 并非全部 pageview 都是空 UA 特征（`device='other' AND device_browser='' AND device_model=''`，即 `blank_count < pv_count`，正常 `device=''` / `device='desktop'` 夹具与混合 UA 的 key 不误排）；④ `ip_label=''` 或不在「高置信同源爬虫池」集合中。爬虫池按同一 `ip_label`（/24 掩码）当日聚合：`crawler >= PV_HUMAN_POOL_CRAWLER_MIN` 且 pageview 去重 `visitor_key >= PV_HUMAN_POOL_UV_MIN` 且 **`click = 0`**；零点击是保护共享 NAT/CGNAT 下真人的必要条件。
- **四个环境变量**（`humanUvCleanConfig()` 读取并归一化，非法值回落默认）：`PV_HUMAN_UV_MODE=off|observe|enforce`（默认 `enforce`，非法值回落 `enforce`，非 `enforce` 保持旧 SQL 语义）、`PV_HUMAN_MAX_DAILY_PAGES`（默认 `50`，最小 `2`）、`PV_HUMAN_POOL_CRAWLER_MIN`（默认 `20`，最小 `1`）、`PV_HUMAN_POOL_UV_MIN`（默认 `5`，最小 `1`）；与 `PV_HUMAN_MODE` 访问层窗口独立，不旁路请求、不改 robots/GEO、不按国家/IP 封禁。
- **边界与回退**：纯统计降噪、非安全边界，换 IP 或慢速抓取仍可绕过；共享 NAT/CGNAT 下若出现误伤（同段高 crawler 与多访客碰巧无点击，或单日正常高频浏览），可设 `PV_HUMAN_UV_MODE=observe` 观测对比或 `off` 完全回退旧语义，再按业务调阈值。

### 访客执行证明与交互真人 UV（2027-01-01）

- **背景**：生产诊断显示 2027-01-01 当日 1074 UV 中仅 17 个访客有 `dwell`、10 个有 `ui_click`、0 登录，UA 大量为微信 7/Android 6/Chrome 4/空 UA，24 小时分布熵 0.976；且 `is_clean` 逐 PV 计数导致 `todayUvClean` 与 `todayUv` 恒等，`dwell/click` 与 `pageview` 的 `visitor_key` 派生输入不同（完整 UA vs 设备大类）永远关联不上。本轮把判定从「请求特征」升级为「页面 JS 是否真的执行」。
- **执行证明**：`src/lib/visitor-proof.ts` 提供 HMAC 短期令牌（TTL 30 分钟、时钟偏差 60s、绑定 `visitorKey` 与签发秒，`VISITOR_CONFIRM_COOKIE='zhxb_vc'` HttpOnly + SameSite=Lax，跟随 `isHttps` 决定 Secure）。`proxy.ts` 的 `collectPageview(req, pathname, res, secure)` 在写 pageview 前把令牌写入响应 cookie（复用已派生的 `visitorKey`，不新增 `makePageviewVisitorKey(` / `classifyDevice(ua)` 调用点，保持既有源码守护）。`src/components/visit-confirm-tracker.tsx` 挂在 `(site)/layout.tsx`：每次进页面上报 `view_confirm`（带客户端环境风险位），首次用户手势（`pointerdown`/`keydown`/`touchstart`/`wheel`）上报一次 `engage`。
- **接口校验**：`/api/events` 新增 `kind='view_confirm' | 'engage'`（`stat.ts` 的 `StatEventKind` 与 `KINDS` 白名单同步，否则会被降级成 pageview）；两者必须携带有效令牌（`verifyVisitorToken(token, visitorKey)` 失败或 path 不在 `isKnownPageRoute` 白名单时静默返回 `200 { ok: true, ignored: true }`，绝不落库也不回 4xx——本机/被排除 IP 等未下发 cookie 的页面上报不能在浏览器控制台刷 400；统计降噪非安全边界）。`dwell/ui_click/view_confirm/engage` 的 `visitor_key` 统一改用 `makePageviewVisitorKey({ ip, device, day })`，与 pageview 同源可关联。
- **环境风险位**：客户端上报 `risk`，服务端 `sanitizeVisitorRisk` 掩码到 4 个已知位并写 `extra='r<risk>'`：1=`navigator.webdriver`、2=`hardwareConcurrency<=0`、4=屏幕宽/高<=0、8=WebGL 渲染器命中 SwiftShader/llvmpipe/software。`extra='r0'` 即无风险位。风险位只做统计降噪，不是安全边界（可执行 JS 的无头浏览器仍可伪造）。
- **机房来源标记**：`src/lib/idc-ranges.ts` 维护高置信云厂商/IDC CIDR 清单（腾讯云、阿里云、DigitalOcean、Vultr、Hetzner、GCP 等，IPv4，非穷尽），`proxy.ts` 在 pageview 写 `extra='idc'`——只标记不封禁、不改访问放行。
- **统计口径（`statOverview` 纯追加字段，不改 `todayPv/todayUv/todayUvClean` 旧 SQL 与兜底）**：`todayUvConfirmed` = 当日 `kind='view_confirm' AND extra='r0'` 去重 `visitor_key`；`todayUvHuman` = confirmed 中当日有 `dwell/ui_click/engage` 且不在 `pageview.extra='idc'` 集合内的去重访客；`todayUvIdc` = 当日 `pageview.extra='idc'` 去重访客。查询异常兜底均为 0。`/admin` 与 `/admin/analytics` 在既有「今日真人 UV」卡片后新增三张卡片展示（旧卡片标题与说明文案保留）。
- **边界**：只影响统计展示，不阻断请求、不改 robots/GEO；`view_confirm`/`engage` 与 `dwell` 等新事件保留 180 天随明细清理；无交互的真人（只读不点）会计入 confirmed 但不计入 human，属设计取舍。`statDimensions().onlineIps`（近 5 分钟在线 IP TOP10）的 `hits` 排除 `view_confirm/engage`，避免执行证明把在线来源事件数放大。

### 真人点击判据与点击侧行为窗口（2026-12-23）

- **判定入口与顺序**：`src/lib/stat-collect.ts` 新增 `classifyClickHuman({ ua, key, nowMs })`，顺序为 `isProbeUserAgent`（探针 UA）→ `isCrawlerUserAgent`（公开爬虫 UA，沿用 `CRAWLER_UA_RE` 与 `crawlerBrand`，禁止泛匹配 `/bot|crawler/i`）→ `checkClickBehaviorBurst`（行为窗口），返回 `{ human, reason }`，`reason` 为 `"" | "crawler" | "probe" | "burst"`。未知 UA（如 `test-agent`）默认 `human=true`，保证既有统计测试不回归。
- **行为窗口与环境变量**（独立于 PV 侧 `PV_BEHAVIOR_*` 与 `RATE_LIMIT_MULTIPLIER`）：`CLICK_BEHAVIOR_MODE=off|observe|enforce`（默认 `enforce`，非法回退 `enforce`）、`CLICK_BEHAVIOR_MAX_CLICKS`（默认 `15`，最小 `2`）、`CLICK_BEHAVIOR_WINDOW_MS`（默认 `60000`，最小 `1000`）、`CLICK_BEHAVIOR_MAP_CAP`（默认 `10000`，最小 `100`）；非法/非安全整数回退默认。`off` 直接放行且不分配状态，`observe` 只更新窗口不判异常，`enforce` 命中才判异常。纯函数 `evaluateClickBehaviorWindow(state, { key, nowMs, windowMs, maxClicks })` 先按 `nowMs - at < windowMs` 过滤过期项，再数窗口内点击次数，`>= maxClicks` 判异常，`next.entries` 限长 `maxClicks*4`，`nowMs` 注入不调 `Date.now()`。状态挂 `globalThis.__zhxbClickBehavior`（满足 no-module-level-mutable-cache），按来源键 expire 清理 + LRU 淘汰且保留当前 key，由 `closeStore()` 清零。
- **写入与口径边界**：`trackClick()` 保留 `isExcludedStatIp` 唯一早退；用 `meta?.ip ?? visitorKey` 作行为窗口键（无 IP 时用 HMAC 派生键，避免空 key 合并所有匿名点击）。真人维持原行为（`link_clicks.is_clean=1`、`clicks_clean+1`、`pv_clean+1`、`kind='click'`）；非真人仍写旧列（`link_clicks.is_clean=0`、`post_links.clicks+1`、`posts.pv+1`，不回滚历史），**不写** `clicks_clean`/`pv_clean`，`recordStat` 改记 `kind='crawler'`、`sourceType='crawler'`、`source` 为 `Bot-Burst` 或 `crawlerBrand(ua) || 'Bot-Click'`、`visitorKey=''`、`deviceModel/Os/Browser=''`，保留 `region`/`ipLabel` 与完整 IP 第二参数。因此前台与热榜的 clean 点击只含真人，后台「今日真人转链点击」自动排除爬虫/异常，爬虫画像可读到屏蔽量；`crawler` 旁路不进 `stat_daily`/`statSeries`/`statRegionClicks`/`statClickIps`。
- **后台展示与 OAuth 登录补齐**：`/admin/analytics` 将「今日转链点击」改为「今日真人转链点击（已排除爬虫/异常）」，新增「近 7 天屏蔽异常点击（含已知爬虫旁路）」卡片（从 `statCrawlers(7).brands` 聚合 `Bot-Click`/`Bot-Burst` 的 hits，该查询 LIMIT 10，且已知爬虫旁路如 `Bot-Profile`/品牌事件不在该卡片中）；「登录时段分布（近 7 天）」补注「仅统计站点登录/注册成功（含 OAuth），不含后台登录」，OAuth 回调在 `await setUserCookie(userId)` 之后调 `recordLoginStat({ ip, ua, hints })` 补齐事件，不记邮箱/user id。
- **已知取舍**：按来源键 60s 内已有 ≥15 次点击时，第 16 次起判异常，共享 NAT（公司/校园/运营商出口）可能误伤正常高频点击（只影响统计展示，不阻断跳转）；误伤时先设 `CLICK_BEHAVIOR_MODE=observe` 观测再调阈值，或设 `off` 完全关闭。本判定是统计降噪非安全边界，换 IP 或慢速抓取仍可绕过。

### 干净点击口径（2026-12-03，v34/v35/v36）

- 用户授权「不回滚历史值，新增干净口径」：migrations v34/v35/v36 分别为 `link_clicks.is_clean`、`post_links.clicks_clean`、`posts.pv_clean` 加列，均为 `INTEGER NOT NULL DEFAULT 0` 的单列单迁移 + 单列 guard；**不要**把这三列写进 `SCHEMA_SQL` 的 `CREATE TABLE`，否则新库启动会 duplicate column。历史行默认 0，只作为历史累计说明，不参与主展示与热榜 score；干净列从 v34/v35/v36 迁移启用时起算，不回填历史行（文案不写死某一时刻）。
- `trackClick()` 早退后，真人点击仍写旧列（`link_clicks` 明细、`post_links.clicks`、`posts.pv`），同时显式写 `is_clean=1` 并并行自增 `clicks_clean` / `pv_clean`；2026-12-23 起经 `classifyClickHuman` 判非真人的点击仍写旧列但 `is_clean=0`、不写 clean 列（详见「真人点击判据与点击侧行为窗口」）。公网非 admin 来源才写，本机/私网/admin 白名单来源三张表与 clean 列都不写。
- 展示与查询：`FEED_SELECT` 保留 `clicks` 并新增 `clicks_clean = SUM(post_links.clicks_clean)`；`getPost()` 的 links 保留 `clicks` 并新增 `clicks_clean`；`getStats()` 保留 `clicks`（全量明细存量）并新增 `clicksClean = SUM(post_links.clicks_clean)`（干净累计值，不受 30 天明细清理影响）。后台累计卡主数字与详情页「次转链」用 clean 值，历史累计仅在后台以小字展示；`/api/metrics` 新增 `zhxb_clicks_clean_total`，保留 `zhxb_clicks_total`。
- 热榜：`rankPostsUncached()` 保留 `window_clicks`（全量）供对照，新增 `window_clicks_clean`（近窗口 `is_clean=1`）；score 来源改为 `window_clicks_clean * 3 + p.hot * 2 + p.pv_clean * 0.02`，并 select `pv_clean`。`/rank/[window]` 展示 clean 窗口计数。

## 访客深度分析 / 爬虫 / 安全预警（2026-11-23，v12）

- `/admin/analytics` 新增六块只读面板：访客留存（本周活跃天数分桶）、登录时段分布（近 7 天 24 桶）、停留质量与退出页（深读率/跳出率/退出页 TOP10）、页面点击分布（近 7 天九宫格热力 + 路径 TOP10）、爬虫画像（品牌 TOP）、安全预警（近 24h 信号类型 + 来源 IP / 老数据脱敏段 TOP）。
- migrations v12/v13 给 stat_events 各加一列：`visitor_stable`（HMAC(ip|ua|week) 周轮换键，**仅 pageview 写入**，跨桶不可关联，隐私窗口 ≤7 天）与 `extra`（JSON，如 ui_click 的 `{"g":5,"el":"a"}`）。**单列单迁移 + 单列 guard**：合并成一条迁移时，极端「半列库」会 duplicate column 崩溃启动（终审抓到并拆分）；schema.ts 新库直建，索引不需要（窗口查询全扫量级可控）。
- 新 kind：`ui_click`（页面内点击，与转链 click 口径完全隔离）/ `crawler`（爬虫旁路，品牌短名进 source）/ `sec`（安全事件：admin_blocked / oversize / bad_post_id / rate_limited）。三者都**不进 stat_daily**（rollup 只认 pageview/click），实时查询即口径。
- 采集点：`proxy.ts` 爬虫旁路（isCrawlerUserAgent 命中→crawler 事件，`crawlerBrand()` 产品牌名，每 IP 120/min 节流，与真实抓取速率对齐）与三处 sec 埋点（每 IP 5/min 节流，换 IP 的分布式扫描器可绕过——由 prune 保留期兜底，属已知取舍）；`api/events/route.ts` 扩 ui_click 分支（path 必须命中 isKnownPageRoute 白名单、九宫格 1-9、el ∈ a/b/u；per-IP 60/min + 全站 1200/min）；前端 `click-tracker.tsx` 挂 `(site)` 布局，单次加载 ≤30 条、200ms 合并、坐标钳制、点击瞬间快照路径、sendBeacon。
- 监控：`/api/metrics` 新增 `zhxb_stat_events_24h{kind}` gauge（墙钟口径 stampMinutesAgo），外部监控可对 sec 突增直接配告警规则。
- 保留期：`scripts/prune-stat-events.mjs` 按 `STAT_RETENTION_DAYS`（默认 180 天）分批删 stat_events 老行（5000/批，WAL+busy_timeout），已挂进 `deploy/stats-cron.sh` 每日聚合之后；stat_daily 日聚合不受清理影响。
- 已知取舍：未知路径扫描（/wp-login.php 等）不记录（避免把 favicon 级 404 噪音当攻击），由 nginx 层限流兜底；dwell 不存毫秒，深读率 = 停留事件 / 详情 PV 的近似口径。
- 已知取舍（60s 行为窗口）：按派生 visitor_key 计不同 path，共享 NAT（公司/校园/运营商出口）下正常用户短时浏览 ≥20 个不同页面可能被误判为抓取并旁路（不增长 PV/UV，仅留 `crawler/Bot-Profile`）。误伤时先设 `PV_BEHAVIOR_MODE=observe` 只观测不旁路，结合 `PV_BEHAVIOR_MAX_DISTINCT_PATHS` / `PV_BEHAVIOR_WINDOW_MS` 调参后再回 `enforce`；确认窗口带来副作用可设 `PV_BEHAVIOR_MODE=off` 完全关闭。此判定是统计降噪而非安全边界（换 IP 或慢速抓取仍可绕过），点击侧独立判定见「真人点击判据与点击侧行为窗口」。

## 设备明细（2026-11-23，v14/v15/v16）

- `stat_events` 新增 `device_model`（clip 32）/ `device_os`（clip 24）/ `device_browser`（clip 24）三列，各列独立单迁移单 guard（v12 终审定下的规矩）；仅 pageview 与 login 有意义，crawler/sec 留空。
- 解析在 `stat-dimensions.ts` 的 `parseDeviceDetail(ua)`（纯函数自写正则，零新依赖——ua-parser-js 有供应链前科且 constraints 反对加运行时依赖）：浏览器壳优先（微信/QQ/UC/夸克/百度/华为/小米/OPPO/vivo 先于 Chrome 兜底）、浏览器只留主版本、OS 只到大版本、Android 型号逐段过滤语言段（zh-CN）/冻结占位 K/WebView 标记 wv。
- **client hints 合并**（`mergeClientHints`，UA-CH 预埋）：next.config.ts 声明 `Accept-CH: Sec-CH-UA-Model, Sec-CH-UA-Platform-Version`，浏览器记住后在 **HTTPS** 的后续同源请求带高熵头，采集侧按优先级合并——model 非空即覆盖（补安卓冻结 UA 的真实型号，含括号/Mozilla/Build 特征的伪造值整体拒绝）；os 仅 Windows 按 platform-version 拆 10/11（≥13 → 11，1-12 → 10，其余平台一律不用避免口径翻新）；browser 故意不读 sec-ch-ua（低熵品牌表会把微信/QQ 全显示成 Chromium，反而劣化壳优先结果）。**纯 HTTP 部署下 ch 头为空，函数等价恒等**——预埋零成本；ICP 已通过（闽ICP备2026049182号-1），HTTPS 已于 2026-12-04 启用，HTTPS 后续同源请求会自动带高熵头并参与合并；应用代码未改。
- `/admin/analytics` 设备面板三榜（今日口径）：设备型号 / 系统版本 / 浏览器版本 TOP10；类目 >10 时 TOP10 之外自动合并成「其他 N 类」一行（statDeviceDetail 的 totals 聚合查出总数与去重类目数，展示层拼接）；无明细 PV 计数在面板说明里展示。
- 隐私基线不变：完整 UA 绝不落库；三列都是粗粒度文本；ch 是客户端可控输入，与 UA 同款清洗（去引号/截断/伪造特征拒绝——含括号/分号/Mozilla/Build/AppleWebKit/Gecko 的值整体拒绝保留 base），10 样本 × 特征循环断言守护。注意 `device_model` 在 HTTPS + ch 生效后是**设备级精确机型字符串**（如 "HUAWEI P60 Pro"），但它只是设备属性、非用户身份，且不与完整 UA 原文关联落库（同行 `ip_full` 仅用于后台安全审计、仅后台可见、保留 180 天）。

## 邮件订阅与每日精选（2026-11-23，v0.9.35）

- **为什么是邮件**：Web Push 与 PWA 安装都被浏览器强制要求 HTTPS；2026-11-23 立项时本站仍是纯 HTTP，技术上不可用；HTTPS 已于 2026-12-04 上线（ICP 已通过，闽ICP备2026049182号-1，证书含 www、443 实测 200），能力前置已满足，生产已配置 VAPID 并持续 webpush ok（2026-12-31 只读核对）；邮件继续保留为主动触达渠道。
- **双 opt-in**：`email_subscribers`（email/token/confirmed_at/unsubscribed_at，**不存 IP/UA**）。提交后只发确认信，**点确认链接才进发送列表**；防止「替他人订阅」把投诉率推高、拖垮发信域。未确认记录 30 天后由 daily 脚本清理（隐私政策已披露）。
- **联系邮箱作 Reply-To**：`NEXT_PUBLIC_CONTACT_EMAIL` 配成合法且非占位邮箱时，登录验证码、订阅确认信与每日精选都以它作 `replyTo`，验证码/确认信正文附一行核实提示；未配置或命中占位规则时不加该字段，发送与未配置 SMTP 时的降级行为均保持原样，SMTP 凭据不进邮件内容与日志。
- **退订必须 POST**：`/api/unsubscribe` 的 GET 只渲染确认页，POST 才落库。原因：Outlook Safe Links / Proofpoint / Mimecast 会在投递时预取正文链接，GET 即退订会让用户毫不知情被退订（评审抓过的阻断项）。邮件同时带 `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click`（RFC 8058，Gmail/Yahoo 2024 起对批量发信的硬要求）。
- **选品**：1.2 万帖/天绝不逐帖推送，只发「过去 24h 最值得点的 8 条」（优先 `link_clicks` 热度，不足用最新补齐）。
- **单一实现**：模板/选品在 `deploy/digest/digest-core.mjs`（纯 `.mjs`，不 import 任何 `.ts`）。cron 由 `deploy/digest-cron.sh` 在 active 容器内执行 `digest/send-digest.mjs`（Dockerfile runner 用 `COPY --from=builder /app/deploy/digest/ ./digest/`），单测 import 同一份 `digest-core.mjs`。宿主 `/srv/xianbaoju/node_modules` 不完整，禁止在宿主直接跑——历史故障：旧脚本 import `src/lib` 的 `.ts` 依赖链触发 `Cannot find package 'ip2region'`（见 BUG经验录 33.3/33.4）。
- **发送上限**：`DIGEST_MAX_PER_RUN` 默认 300。与登录验证码共用同一个 SMTP 账号时，免费邮箱有每日收件上限，封号会**连带打死邮箱登录**——放量前必须换独立发信服务（专用子域/第三方 ESP），这是当前最大的运维风险。
- **调度**：`/etc/cron.d/xianbaoju-digest` 每日 08:00 CST 跑 `deploy/digest-cron.sh`；一天一行 `digest_runs`，重复运行同日自动跳过；单封失败不重试（避免被当垃圾源）。
- **推送通道 config（2026-12-31 更新）**：`/admin/push` 通道 `config` 为 JSON，除投递条件 `channelSlug` / `keywords` / `minPrice` 外，支持加签与 @所有人 `secret` / `atAll`，以及三个策略键 `quietStart`、`quietEnd`（免打扰起止时刻，站点时区 `HH:MM`，`quietStart > quietEnd` 表示跨零点窗口；默认空串=免打扰关闭，**不是 0**；必须同时填写且不能相同）与 `mergeWindowSec`（同类消息合并窗口秒数，0–3600 整数；默认 `0` = 合并关闭）。通道级与 `/settings/notify` 用户级偏好叠加生效，详见 `docs/features/push-policy.md` 与下方小节。

### 推送通道后台与偏好回显（2026-12-31）

- **`/admin/push` 配置键**：`config` JSON 内所有键在写入前由 `assertPushChannelConfig` 逐项校验类型，后台新增（`addPushChannelAction`）与 `/api/push/test` 共用同一口径：
  - `channelSlug`（字符串）、`keywords`（字符串，逗号/空白分隔，与 `channelSlug` / `minPrice` 之间「与」、词内「或」，非字符串拒绝）、`minPrice`（非负有限数字，数值字符串按数字解析；有 `minPrice` 时无价格帖不命中，`minPrice:0` 也要求有价格）。
  - `secret`（字符串，仅钉钉/飞书，使用前自动 trim 首尾空白；非字符串拒绝，空白视为未配置，其它通道类型填非空 `secret` 报「secret 仅支持钉钉/飞书加签」）：钉钉 URL 追加 `timestamp`（毫秒）+ `sign`，`sign` 为 ``HMAC-SHA256(secret, `${timestampMs}\n${secret}`)`` 的 base64，再进入 query；飞书在请求体顶层传 `timestamp`（秒级）与 `sign`，`sign` 为 ``HMAC-SHA256(secret, `${timestampSec}\n${secret}`)`` 的 base64，不 urlencode。企业微信不支持加签。
  - `atAll`（布尔值，兼容 `"true"` / `"false"` / `"1"` / `"0"` 字符串写法）：钉钉用 `at.isAtAll`；飞书追加一条 lark_md 元素 `<at user_id="all">所有人</at>`；企业微信不支持 @所有人（仅 webhook key）。
  - `quietStart` / `quietEnd`（字符串 `HH:MM`，默认空串，空串=免打扰关闭；单边填写报「免打扰开始和结束必须同时填写」，格式非法或起止相同报「免打扰时段不合法」）、`mergeWindowSec`（0–3600 整数，默认 `0`，非法报「合并窗口不合法」）。
- **测试不受免打扰/合并影响**：后台「测试」与 `/api/push/test` 走 `testChannel`（无 post），绕过用户规则、免打扰与合并窗口，保持「点测试必达」；Web Push 无订阅时报「没有已订阅的浏览器」。
- **厂商业务错误与自动停用**：HTTP 200 但业务码非 0 视为失败并写 error 日志（钉钉/企微取 `errcode`，飞书取 `code` 或 `StatusCode`）；致命业务码（钉钉 310000/300001/40001/40014/42001、飞书 19021/19024/99991663/99991664、企微 93000/40001/40014/42001）与 HTTP 401/403/404 自动停用通道，其余只累加 `fail_count`；分类明细见 `docs/features/push-policy.md`。
- **`/settings/notify` 偏好回显**：`src/components/push-preferences.tsx` 用 `navigator.serviceWorker.getRegistration()`（无订阅时不用 `serviceWorker.ready`，避免未注册 SW 时永久等待）取当前订阅 `endpoint`，调只读 `GET /api/push/preferences?endpoint=...`（`Cache-Control: no-store`，限流 local 300/60s、非 local 60/60s，endpoint 白名单校验非法 400，已绑定他人返回 403，未登记返回 `{ ok: true, exists: false, prefs }`，已登记返回 `{ ok: true, exists: true, prefs: { quietStart, quietEnd, mergeWindowSec } }`）回显当前浏览器订阅的免打扰/合并窗口。
- **保存 action 错误码**（`savePushPreferencesAction` 跳回 `/settings/notify?error=<code>`）：`pref`（输入不合法）、`pref-missing`（订阅未登记/已失效，update 返回 false）、`pref-owner`（绑定他人）、`rate`（20 次/小时独立桶 `push-pref:`）；成功后 `ok=pref`。
- **后台相关残量（2026-12-31）**：生产仅建了 Web Push 通道（enabled），其余 5 个站长通道（Bark/ntfy/钉钉/飞书/企微）未建；后台新增通道校验失败仍静默 return（无错误提示）；后台暂无订阅者手动清理入口（失效订阅在发送失败时自动清理）；`/api/push/test` 对 `webpush` type 会向全部订阅者发测试且无限流；每日精选邮件已确认订阅 0（`digest_runs` 记为 `no-subscribers`）。

## 内容审核策略（2026-12-05 起）

- **前置不再转人工**：采集入库即 `published`，启动期质量复检（`src/lib/defaults.ts` 的微博/论坛标题规则）与自动审核的 `keep/转人工` 判定默认都不再把帖子打回 `draft`。生产通过 `PREPUBLISH_MANUAL_REVIEW=0` 生效；留空/1 保留旧闸门供回归与回滚。
- **事后反馈才进人工队列（2026-12-05 起 2 人阈值）**：`/feedback` 表单带合法 `postId` 且通过验证码/限流/去重后，先记录反馈者去重键；同一帖满 **2 个不同人** 才由 `returnPostToManualReview()` 原子把对应 `published` 帖改为 `draft`，`reviewed_at` 写 `feedback-pending` 哨兵。1 人举报只留反馈记录、不撤帖。后台 `/admin` 的「待审核」与 `/admin/feedback` 都能看到，反馈列表显示「N 人反馈」；人工通过/驳回会改写成正常时间戳。
- **反馈者身份口径**：只存 `makeFeedbackReporterKey()` 生成的 `HMAC(ip 前缀|feedback-reporter)` 摘要到 `feedback_reports`（UNIQUE(post_id, reporter_key)），IP 前缀口径为 IPv4 /24、IPv6 /48，不含 UA；不存原始 IP / UA / 联系方式；同人反复举报只算一次，盐复用 `STAT_VISITOR_SALT` / `ADMIN_SECRET`。`/admin/feedback` 仍可一键撤下到回收站。
- **自动审核不得抢先放行举报帖**：`listAutoReviewCandidates()` 只捞 `reviewed_at=''` 的草稿，`feedback-pending` 明确排除；`resolveFeedbackReport()` 接受 `published`/`draft`，所以举报帖进人工队列后仍可一键撤下到回收站。
- 既有 `judgePost()` 的 `keep` 语义与单测断言未改，只在 `runAutoReviewOnce()` 写日志/执行时按策略把 `keep` 映射为 `approve` 并追加理由，保证不放宽 `tests/**` 既有断言。

## 已知坑

- **Accept-CH 生效时序**：非 Critical-CH，浏览器要先见过一次声明头、同一会话的后续导航才带高熵头——新会话首次导航不带 hints 属预期，不是缺陷。

- `analytics` 页只读，没有任何写 Action；想加导出就在 `actions.ts` 新增并挂 `requireAdminAction`。
- 后台登录页本身也走限流桶，压测/自动化连续登录会把自己锁住 10 分钟。
- `proxy.ts` 里的 IP 闸门用 `$remote_addr`（nginx 覆盖 `X-Real-IP`），本地直连 3000 时 IP 判定会与线上不同，测 IP 白名单必须在近似线上的链路跑。
- 生产 443 已放行、公网域名 80→301（2026-12-04）；会话 Cookie 的 Secure 仍靠 `X-Forwarded-Proto=$scheme` 判断，HTTPS 后自动恢复 Secure，`127.0.0.1`/`localhost` 的 80 完整反代保留为内部探针例外；nginx 配置漂移会让后台反复掉登录。

## QQ 机器人登录（`/admin/napcat`，2026-12-23）

- **入口与页面**：后台顶栏新增「QQ 登录」导航（`src/app/admin/(protected)/layout.tsx`），页面 `/admin/napcat` 为 Server Component（`await requireAdmin()`），渲染只读面板 `src/components/admin-napcat-login.tsx`（`"use client"`，使用现有 `.panel` / `.tag` / `.mini-btn` 等样式类，不改 `globals.css`）。离线时直接展示最新二维码，在线时展示昵称/QQ 号并隐藏二维码。
- **API**：`GET /api/admin/napcat` 返回 `{ status, qr }`（`qr` 仅元数据：`available` / `mtimeMs` / `size` / `reason`，不回传图片本体、文件路径或 token）；`GET /api/admin/napcat/qr` 返回 `image/png`（带 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`），二维码缺失/非法/超限时返回 404 `{ error: "qr_unavailable", reason }`。两者均 `export const dynamic = "force-dynamic"` 且所有响应 `no-store`。
- **鉴权**：仅管理员会话可访问（`isAdmin()`，与后台其余接口同源 `zh_admin` Cookie）；未登录返回 `401 { error: "unauthorized" }`，不做 `redirect`。`/admin*` 仍走 `proxy.ts` 的 IP 闸门与 `X-Robots-Tag`。
- **数据来源**：二维码读取 `NAPCAT_QR_PATH`（默认 `/app/napcat-cache/qrcode.png`；生产 compose 把宿主机 `/srv/xianbaoju-napcat/cache` 只读挂载到 `/app/napcat-cache`），读取前校验 ≤1MB 与 PNG 8 字节签名，任何异常降级为 `missing`/`invalid`/`too_large` 不抛错。登录状态读 `ONEBOT_API_BASE` + `ONEBOT_TOKEN`，以 `Authorization: Bearer <token>` 调 `${base}/get_status`（3 秒超时、`no-store`），在线时再调 `${base}/get_login_info`；token 只进请求头，不进入返回值、错误字符串或日志，错误仅回固定枚举 `onebot_not_configured` / `onebot_timeout` / `onebot_unreachable`。`ONEBOT_API_BASE` 校验口径与 `qq-notify` 一致（http 仅限本机/容器网关，拒绝内嵌凭据/query/hash）。
- **轮询与刷新**：前端每 4 秒轮询 `/api/admin/napcat`（卸载时清理定时器并 abort 在途请求），另有「立即刷新」按钮；二维码约每 2 分钟由 NapCat 自动刷新，图片以 `?t=<mtimeMs>` 破缓存，扫码成功且 `online=true` 后页面自动切换为在线账号信息。
- **不变量**：本页只读展示，无任何写操作 / Server Action，不修改 NapCat 配置，也不触发登录、登出或重启；二维码文件缺失或挂载未生效时只提示，不崩溃。

## 联盟订单（`/admin/orders`，2026-12-23）

- 只读页，无任何写 Action；数据来自同机快照文件 `data/affiliate-orders.json`（与主库同目录，可用 `AFFILIATE_ORDERS_FILE` 覆盖），读取走 `src/lib/jd-orders-store.ts`，文件缺失/损坏回退空快照不让后台 500；不写主库、不改 schema/迁移。
- 同步入口：`npm run orders:sync`（`scripts/jd-order-sync.mjs` 转发 `src/lib/jd-orders-sync-args.ts` 参数解析 + `src/lib/jd-orders-sync-cli.ts` 实现），默认按京东更新时间（type=3）从游标回看 5 分钟重叠、≤1 小时窗口分页拉取，同一 `orderId+skuId` 幂等 upsert，游标与行落快照；`--dry-run` 只查看不写，`--hours/--days/--from/--to/--type` 可按需覆盖范围（显式补拉历史时段不回退已有游标）。切换 `--type`（如先按 type=1 下单时间推进游标）时建议配合 `--from` 显式范围，避免沿用另一口径游标漏边界订单。
- 展示：订单数 / 订单行与件数 / 预估佣金（`estimateFee`）/ 实际佣金（`actualFee`）汇总；表格按订单号/商品名/`post_<id>` 过滤，最多展示 200 行。
- 归因口径：`subUnionId` 需京东联盟运营开放白名单才回传，未开通时订单仍归我方 siteId/positionId，但页面归因列显示「（无归因）」（`subUnionId 未回传`），仅能按推广位与下单时间人工核对。
- 导航入口在 `src/app/admin/(protected)/layout.tsx` 的「联盟订单」。

## 访问闸门手动开关（`/admin/geo-gate`，2026-12-30）

- **单一真值源**：挂载数据卷 `data/geo-gate.json`（容器内 `/app/data/geo-gate.json`，宿主 `/srv/xianbaoju/data/geo-gate.json`），结构 `{ mode: "enforce"|"bypass", allowIps: string[], updatedAt, note }`。应用侧只读写该文件（`src/lib/geo-gate.ts`），不碰宿主机 nginx/fail2ban；三个写操作 `setGeoGateModeAction` / `addGeoGateIpAction` / `removeGeoGateIpAction` 集中在 `src/app/admin/actions.ts` 并全部过 `requireAdminAction`。
- **失败方向**：文件缺失、损坏或超过 8KB 一律按 `enforce` + 空名单处理（fail-closed），不会因开关文件异常而误放行海外 IP。`allowIps` 只收精确 IPv4/IPv6（`isIP`），上限 50，去重；不收 CIDR / 主机名。
- **生效链路**：宿主机 root 同步器 `/usr/local/sbin/xianbaoju-geo-gate-sync.sh` 由 systemd timer 每 5 秒触发，读同一文件并生成 `/etc/nginx/conf.d/xianbaoju-geo-switch.conf`（`$xbj_geo_enabled` 与 `$xbj_geo_manual_allow`）及 `/etc/fail2ban/jail.d/99-geo-manual-allow.conf`（各 jail 的 `ignoreip`），仅在内容变化时 `nginx -t && nginx -s reload` 与 `fail2ban-client set <jail> addignoreip/delignoreip`（不 reload fail2ban、不清空既有封禁）。基线 CN/HK/MO/TW、私有/回环、12 个实测 GitHub CD runner 与 ACME 挑战路径写在 `/etc/nginx/conf.d/xianbaoju-geo.conf` 与既有 jail 配置，不随后台名单变化。
- **语义**：`bypass` 只跳过国家维度屏蔽；AI 训练爬虫 UA 拦截、漏洞路径 404、限流与 fail2ban 行为型封禁仍生效。手动放行 IP 同时进入 nginx geo 与 fail2ban ignoreip，用于 runner 轮换或临时放行单个海外 IP。
- 生产镜像 runner 只 COPY `scripts/backup.mjs`（构建上下文密钥门禁），但会整目录复制 `src/lib/`；同步 CLI 实现在 `src/lib/jd-orders-sync-cli.ts`（`scripts/jd-order-sync.mjs` 只是本地/`npm run orders:sync` 转发入口），因此 web 容器内可直接执行 `docker exec -i ciying-web node --experimental-strip-types src/lib/jd-orders-sync-cli.ts`；快照写在挂载卷 `/app/data`，后台页直接读取。`scripts/affiliate-report.mjs` 不进镜像，本地/CI 对账用。

## 统计面板多图合并为按钮切换（`/admin/analytics`，2027-01-01）

- **组件**：新增 `src/components/admin-tabs.tsx`（`"use client"`，`AdminTabs` + `AdminTabItem`），`useState` 切换当前标签、`useId` 生成唯一 id，图表仍由服务端渲染成 ReactNode 作为 `content` 传入，无新依赖；语义 `role="tablist"/"tab"/"tabpanel"` + `aria-selected`/`aria-controls`/`aria-labelledby`，支持方向键与 Home/End 切换。
- **趋势**：原四块独立 `TrendSection` 面板（近 7/30/90/365 天）合并为页面底部单个整行面板内的 `AdminTabs`（`ariaLabel="趋势时间范围"`），四个标签分别绑定 `statSeries("site", 0, 7/30/90/365)`；365 天仍每 7 天采样一个点（`TrendBlock sampled`，带「每 7 天采样一个点（约 53 个）」说明）；每个标签内新增「区间合计：PV / UV 人次 / 点击」一行（UV 跨天累计为「人次」，与口径说明一致）。旧 `TrendSection` 组件已删除，页面内唯一内联整行面板样式（`className="panel" style={{ padding: 16, marginBottom: 26 }}`）保留在这一处。
- **其余多图面板同样收成按钮切换**：设备分布（大类 / 型号 TOP10 / 系统版本 TOP10 / 浏览器版本 TOP10，空榜自动不生成标签）、安全预警（按事件类型 / 来源 IP TOP10，IP 榜为空时不生成标签）、页面点击分布（九宫格热力 / 点击最多页面 TOP10，热力无数据时不生成标签）；空数据守卫（暂无设备数据 / 近 24 小时无安全事件 / 暂无点击数据）保留。
- **样式**：`globals.css` 新增 `.admin-tabs`（flex + `flex-wrap: wrap` + gap 6px + margin-bottom 12px）并复用既有 `.tab` / `.tab.active` 按钮样式（非激活态补 `border-color: var(--line)`）。
- **契约测试**：`tests/analytics-layout.test.ts` 追加 3 条（趋势合并与 365 采样、其余面板标签化与空态守卫、AdminTabs 客户端语义与样式），既有 3 条断言与 `inlinePanels.length === 1` 未放宽；4 个变异（改采样步长 / 断 onClick / 还原安全预警与设备面板）全部被拦下并逐字节恢复。
