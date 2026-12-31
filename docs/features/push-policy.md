# 推送策略（免打扰与同类消息合并，2026-12-30）

## 入口

- `/settings/notify`：用户免打扰与同类消息合并偏好（`src/app/(site)/settings/notify/page.tsx`、`actions.ts`），与浏览器推送订阅、推送规则同页。
- `/admin/push`：通道 config（`src/app/admin/(protected)/push/page.tsx`、`src/app/admin/actions.ts`），三个策略键 `quietStart`、`quietEnd`、`mergeWindowSec`（值为 `0` 表示关闭）。
- `/push`：面向用户的推送说明页（`src/app/(site)/push/page.tsx`）。
- 分发实现与测试：`src/lib/push.ts`、`tests/push-policy.test.ts`。

## 命令

```bash
npm test                       # 含 tests/push-policy.test.ts（经 tests/migrations-expiry.test.ts side-effect import 挂入）
node --check public/sw.js      # Service Worker 语法检查
```

`package.json` 的 `scripts.test` 是信任根，新增测试文件不直接列入，按既有约定通过 `tests/migrations-expiry.test.ts` 的 side-effect import 挂入 `npm test`。

## 不变量（改动前必读）

1. **免打扰按站点时区**：默认 `Asia/Shanghai`，取时间与时段用 `src/lib/format.ts` 的 `stamp()` / `hhmm()`，不用 `new Date()` 的宿主时区或本地裸串比较；跨零点窗口（如 `23:00`–`07:00`，`quietStart > quietEnd`）必须按「在起点之后 **或** 在终点之前」判定，不能写成 `start <= hhmm <= end`。
2. **合并判据复用 `src/lib/dedupe.ts`**：相似度阈值 `0.82`，两条都有价格且价格差 `>15%` 时不合并（视为同款不同价，往往是更好的价）；合并窗口内按 `mergeWindowSec` 生效，`0` 表示关闭。
3. **静默跳过不计失败**：命中免打扰或合并窗口的推送直接跳过，不调用 `bumpPushFail`，避免通道被误判失效计数而禁用。
4. **`testChannel` 绕过免打扰与合并**：后台「测试」始终真实发一条，不写合并缓存、不受时段拦截，用于验证通道配置本身。
5. **通道级与用户级两层叠加**：`/admin/push` 的通道 config 与 `/settings/notify` 的用户偏好同时生效，各管各的范围，不能只实现一层就认为策略闭环。
6. **匿名重订阅不覆盖偏好**：先匿名订阅 Web Push、之后再登录并绑定订阅到账号时，用户已有的免打扰与合并偏好保持原值，不被默认值覆盖。
7. **迁移 v48 逐列 `sqlGuards`，不改 `schema.ts` 的 `CREATE TABLE`**：与 v34/v35/v36/v46 一致，单列单迁移 + 单列 guard；把新列写进 `SCHEMA_SQL` 会让新库启动 duplicate column，合并成一条迁移会在「半列库」上崩溃。
8. **`public/sw.js` 三条加固与字面锚点**：`install` 用 `event.waitUntil(self.skipWaiting())`；`showNotification` 挂 `.catch` 并包进 `event.waitUntil`；`notificationclick` 仅允许同源 http(s) 跳转（否则回落 `"/"`）并接住 `client.navigate()` 异常。必须保留 `tests/push-channels.test.ts:241-248` 的全部字面锚点（`pushsubscriptionchange`、`pushManager.subscribe(`、`/api/push/subscribe`、`function b64url(`、`b64url(p256dh), auth: b64url(auth)`）。

## 已知坑

- **SQLite 本地时间与站点时区偏差**：`date('now','localtime')` 跟随容器/系统 TZ，与站点时区 `Asia/Shanghai`（及 `TZ_OFFSET` / `SITE_TZ` 覆盖）可能不一致；任何时段判断都不要用它替代 `stamp()` / `hhmm()`。
- **用户级合并缓存仅进程内有效**：缓存挂 `globalThis`（满足 no-module-level-mutable-cache），重启、多进程或多实例间不共享，也不是持久化偏好真值；偏好真值以数据库列为准。
- **多通道各自独立合并**：合并窗口按通道隔离，同一条消息在 A、B 两个通道各自独立计算，不会跨通道合并或共用缓存；通道 config 中的 `mergeWindowSec=0` 只关闭该通道的合并。
