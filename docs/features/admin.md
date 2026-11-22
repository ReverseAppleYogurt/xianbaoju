# 后台（`/admin`）

## 入口

- 登录：`src/app/admin/login/page.tsx` → `loginAction`（`src/app/admin/actions.ts:79`）
- 受保护布局：`src/app/admin/(protected)/layout.tsx`（渲染层 `isAdmin` 校验 + `logoutAction`）
- 页面：`(protected)/page.tsx`（仪表盘 + 帖子管理）、`ads/`、`analytics/`、`auto-review/`、`channels/`、`comments/`、`feedback/`、`push/`、`sources/`、`sources/debug/`
- Action 集中定义：`src/app/admin/actions.ts`（唯一写入口）
- 鉴权：`src/lib/guard.ts`（`requireAdmin` `:10-12`、`requireAdminAction` `:22-53`）；IP 闸门 `src/lib/admin-gate.ts`（`adminGateBlocks` `:88-113`，调用点 `src/proxy.ts:137-145`）；会话 `src/lib/admin-session.ts`

## 命令

```bash
npm run dev:restart                  # 后台改动后用这个，不要 next build
npm test -- tests/admin-gate.test.ts tests/admin-session.test.ts tests/password.test.ts
```

生产入口不对外宣传：侧栏无「后台管理」链接，`/admin` 直访 307 到登录页，并带 `X-Robots-Tag` 抑制收录。

## 不变量（改动前必读）

1. **所有写操作必须过 `requireAdminAction`**（同源 Origin 校验 `:30-38`、`Sec-Fetch-Site` `:40-43`、审计日志 `:45-52`）。新增 Server Action 时忘加 = 越权。
2. **`ADMIN_ALLOWED_IPS` 的失败方向是「配置写错则全阻断」**（`admin-gate.ts:99-101`）。不要为了「先能进」放宽成默认放行。
3. **`ADMIN_SESSION_EPOCH` 是全局吊销开关**：它参与 HMAC 输入（`admin-session.ts:40-45`），改值即让所有既有会话失效。轮换口令时要一起提。
4. **Cookie 名 `zh_admin`，绝对寿命默认 24h**（`ADMIN_SESSION_MAX_HOURS`，`:16-19`），HttpOnly + SameSite=Lax，生产加 Secure（跟随 `X-Forwarded-Proto`）。
5. **登录限流双桶**：全站 20 次/10 分钟（无条件）+ 真实 IP 8 次/10 分钟（`src/lib/login-limits.ts:40-44`）。只保留一个桶等于给爆破留缝。
6. 后台管理的实体是固定集合：ads / channels / comments / push / sources / feedback / posts（帖子入口在仪表盘），**没有** activities 与 post_links 管理页。不要承诺「后台能改活动位」。
7. 广告位只能新增与启停，不能编辑 URL（`addAdAction` `:456`、`toggleAdAction` `:476`），且只展示 1 条。

## 统计维度（2026-11-23）

- `/admin/analytics` 除 PV/UV/来源/频道TOP/停留TOP 外，新增四块只读面板：今日设备分布、今日地域分布（国内省市 / 境外国家，回退粗分大区）、近 5 分钟在线 IP 段 TOP10、近 7 天重复登录 IP 段 TOP10。
- 维度值来自 `src/lib/stat-dimensions.ts`（纯函数：设备大类、大区兜底、脱敏 IP）与 `src/lib/geoip.ts`（Node-only 离线双栈库）：`classifyDevice(ua)` 归手机/平板/桌面/其他；`lookupProvinceCity(ip)` 用 ip2region v4+v6 xdb（零网络请求）解析——国内返回「省|市」、境外返回中文国家名（内置高频映射，未命中回退英文原文）、保留段/非法返回空串，失败回退 `classifyRegion()` 大区；`maskIpLabel(ip)` 只留 IPv4 前三段 / IPv6 前两组。
- 隐私基线：stat_events 只存粗分/省市/国家文本，**绝不存完整 IP / UA / referer**；完整 IP 仅作为 `recordStat(event, ip)` 的第二参数在内存里做本地查表，不进事件对象/SQL/日志。`device/region/ip_label` 三列由 migrations v11 为老库补齐，索引必须在 `POST_DEFAULTS_INDEX_SQL`（迁移后）建，不能写进 `SCHEMA_SQL`。
- GeoIP 单例挂 globalThis（首次双库 open 约 60-95ms，查询 4μs/次），xdb 缺失/损坏返回空并回退大区；`closeStore()` 调 `closeGeo()` 清句柄。Docker runner 双库都 COPY（v4 10.6MB / v6 35.5MB），docker.yml 断言两库都在；非 Docker 部署可用 `GEOIP_XDB_PATH` / `GEOIP_XDB_V6_PATH` 覆盖，缺 v6 时降级为仅 v4（IPv6 归空）。境外国名在面板原样展示（无 `|` 分隔符），国内「省|市」才做短格式。
- 登录事件 `kind='login'` 由 `recordLoginStat()` 在三处登录/注册成功路径写入，用于重复登录画像；KINDS 白名单已含该值。统计查询失败一律返回零值，不让后台 500。

## 已知坑

- `analytics` 页只读，没有任何写 Action；想加导出就在 `actions.ts` 新增并挂 `requireAdminAction`。
- 后台登录页本身也走限流桶，压测/自动化连续登录会把自己锁住 10 分钟。
- `proxy.ts` 里的 IP 闸门用 `$remote_addr`（nginx 覆盖 `X-Real-IP`），本地直连 3000 时 IP 判定会与线上不同，测 IP 白名单必须在近似线上的链路跑。
- 生产只开了 80 端口，会话 Cookie 的 Secure 靠 `X-Forwarded-Proto` 判断；nginx 配置漂移会让后台反复掉登录。
