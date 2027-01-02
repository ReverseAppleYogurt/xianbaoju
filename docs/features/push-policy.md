# 推送策略（免打扰、同类消息合并与通道配置，2026-12-31 更新）

## 入口

- `/settings/notify`：浏览器推送订阅、推送规则（`src/app/(site)/settings/notify/page.tsx`），以及本设备的免打扰与同类消息合并偏好（`src/components/push-preferences.tsx` 回显、`src/app/(site)/settings/notify/actions.ts` 的 `savePushPreferencesAction` 保存）。
- `GET /api/push/preferences?endpoint=...`：偏好回显只读 API（`src/app/api/push/preferences/route.ts`），供 `push-preferences.tsx` 回显当前浏览器订阅的 `quietStart` / `quietEnd` / `mergeWindowSec`。
- `/admin/push`：站长通道 config（`src/app/admin/(protected)/push/page.tsx`、`src/app/admin/actions.ts`），通道级三个策略键 `quietStart`、`quietEnd`、`mergeWindowSec` 与投递条件 `channelSlug`、`keywords`、`minPrice`、`secret`、`atAll` 都写在 `config` JSON 里。
- `/push`：面向用户的推送说明页（`src/app/(site)/push/page.tsx`）。
- 分发实现：`src/lib/push.ts`（`sendToChannel` / `dispatchPost` / `matchesPushChannel` / `assertPushChannelConfig` / `testChannel`）、`src/lib/push-policy.ts`、`src/lib/push-rules.ts`。

## 命令

```bash
npm test                       # 含下列推送测试
node --check public/sw.js      # Service Worker 语法检查
```

测试清单（2026-12-31 核对）：

- `tests/push-channels.test.ts`：通道类型与 `assertPushChannelConfig`（必填 / SSRF / 类型校验）、`matchesPushChannel`、`signDingtalkUrl` / `signFeishuBody` 加签、`findVendorError` 业务码与致命码、`isFatalPushError`、`isSilentSkipResult`、`dispatchPost` 静默跳过与加签/业务码接线的源码契约、`public/sw.js` 与测试路由契约。
- `tests/push-policy.test.ts`：`parseQuietWindow` / `isQuietHours` / `normalizeMergeWindow` / `assertChannelPolicyConfig`（单边免打扰、起止相同必抛）、`dispatchPost` / `sendWebpush` 源码契约、`savePushPreferencesAction` 源码契约（区分 `pref-owner` / `pref-missing`）、v48 迁移与订阅偏好、`updatePushSubscriptionPreferences`、`getRecentPushedPosts`。
- `tests/push-copy.test.ts`：`/push`、`/settings/notify`、`/admin/push` 页面文案、`push-preferences.tsx` 回显与受控表单、`/api/push/preferences` 只读回显与限流、`push-opt-in.tsx` 挂载探测。
- `tests/push-rules.test.ts`、`tests/push-subscriptions.test.ts`：既有用户规则匹配、订阅归属与密钥材料校验。
- `e2e/notify.spec.ts`：Playwright 端到端（推送设置页入口可见）。

测试挂载说明（#62 之后）：`package.json` 的 `scripts.test` 自 ci-suggestions #62 起只禁删减、允许追加；本项目推送新测试仍按既有约定在 `tests/migrations-expiry.test.ts` 追加 side-effect import（`tests/push-channels.test.ts`、`tests/push-policy.test.ts`、`tests/push-copy.test.ts`）；既有 `tests/push-rules.test.ts`、`tests/push-subscriptions.test.ts` 直接列在 `scripts.test`。两种方式现在都合规，新增测试按既有约定走 side-effect import 即可。

## 通道配置键（`/admin/push` 通道 `config` JSON）

通道 `config` 以 JSON 保存，webhook 等地址与下列键都以字符串/数字/布尔原类型存于同一 JSON：

| 键 | 类型 | 语义 |
| --- | --- | --- |
| `channelSlug` | 字符串 | 只推指定频道 slug 的帖子；缺省不限频道。 |
| `keywords` | 字符串 | 逗号（含中文逗号）/空白分隔的关键词；词内「或」，与 `channelSlug` / `minPrice` 之间「与」；标题匹配大小写不敏感。非字符串拒绝写入。 |
| `minPrice` | 非负数字 | 最低价门槛；设置后无价格帖不命中，`minPrice: 0` 也要求帖子必须有价格。 |
| `secret` | 字符串 | 仅钉钉/飞书：加签密钥（使用前自动 trim 首尾空白）。钉钉在 webhook URL 追加 `timestamp`（毫秒）与 `sign`：`sign` = ``HMAC-SHA256(secret, `${timestampMs}\n${secret}`)`` 的 base64，再进入 query；飞书在请求体顶层传 `timestamp`（秒级）与 `sign`：`sign` = 以 `` `${timestampSec}\n${secret}` `` 为 HMAC 密钥、空串为消息的 HMAC-SHA256 的 base64，不 urlencode。企业微信不支持加签。 |
| `atAll` | 布尔 | @所有人：钉钉用 `at.isAtAll`；飞书追加一条 lark_md 元素 `<at user_id="all">所有人</at>`；企业微信不支持 @所有人（仅 webhook key）。 |
| `quietStart` / `quietEnd` | 字符串 | 免打扰起止 `HH:MM`（站点时区，`quietStart > quietEnd` 表示跨零点）。默认空串，空串=免打扰关闭（**不是 `0`**）；两个必须同时填写且不能相同。 |
| `mergeWindowSec` | 整数 0–3600 | 同类消息合并窗口秒数，默认 `0`（0=合并关闭）。 |

### 写入前校验（`assertPushChannelConfig`）

后台新增通道（`addPushChannelAction`）与 `/api/push/test` 共用 `assertPushChannelConfig`：先校验出站地址（SSRF / 必填字段），再逐项校验类型：

- `quietStart` / `quietEnd`：非空时必须是合法 `HH:MM`；单边填写报「免打扰开始和结束必须同时填写」，格式非法或起止相同报「免打扰时段不合法」；空串/缺省通过（=免打扰关闭）。
- `mergeWindowSec`：`0–3600` 整数，空/缺省归 `0`；非法报「合并窗口不合法」。
- `keywords`、`channelSlug`、`secret`：必须是字符串，非字符串拒绝（分别报「keywords 必须是字符串」/「channelSlug 必须是字符串」/「secret 必须是字符串」）；`secret` 仅钉钉/飞书，空白视为未配置，其它通道类型填了非空 `secret` 报「secret 仅支持钉钉/飞书加签」。
- `minPrice`：非负有限数字（`0` 合法，数值字符串按数字解析），非法报「minPrice 必须是非负数字」。
- `atAll`：布尔值（兼容 `"true"` / `"false"` / `"1"` / `"0"` 字符串写法），其它类型报「atAll 必须是布尔值」。

## 不变量（改动前必读）

1. **免打扰按站点时区**：默认 `Asia/Shanghai`，取时间与时段用 `src/lib/format.ts` 的 `stamp()` / `hhmm()`，不用 `new Date()` 的宿主时区或本地裸串比较；跨零点窗口（如 `23:00`–`07:00`，`quietStart > quietEnd`）必须按「在起点之后 **或** 在终点之前」判定，不能写成 `start <= hhmm <= end`。
2. **合并判据复用 `src/lib/dedupe.ts`**：相似度阈值 `0.82`，两条都有价格且价格差 `>15%` 时不合并（视为同款不同价，往往是更好的价）；合并窗口内按 `mergeWindowSec` 生效，`0` 表示合并关闭。
3. **默认值与关闭语义**：`quietStart` / `quietEnd` 默认空串，空串=免打扰关闭，**不是 `0`**；两个必须同时填写且不能相同，否则写入校验报「免打扰开始和结束必须同时填写」/「免打扰时段不合法」。`mergeWindowSec` 默认 `0`（0=合并关闭，范围 0–3600 整数，非法报「合并窗口不合法」）。
4. **静默跳过不计失败、不记成功日志**：命中免打扰或合并窗口、被用户规则过滤、或没有任何订阅时，采集分发不抛错、不写 `push_logs`、不调用 `bumpPushFail`；详见 §静默跳过与日志语义。
5. **`testChannel` 绕过规则、免打扰与合并**：后台「测试」与 `/api/push/test`（`testChannel`，无 post）始终真实发一条，不写合并缓存、不受时段拦截、不过滤用户规则，保持「点测试必达」；Web Push 无订阅时点测试报「没有已订阅的浏览器」。
6. **通道级与用户级两层叠加**：`/admin/push` 的通道 config 与 `/settings/notify` 的用户偏好同时生效，各管各的范围，不能只实现一层就认为策略闭环。
7. **匿名重订阅不覆盖偏好**：先匿名订阅 Web Push、之后再登录并绑定订阅到账号时，用户已有的免打扰与合并偏好保持原值，不被默认值覆盖。
8. **迁移 v48 逐列 `sqlGuards`，不改 `schema.ts` 的 `CREATE TABLE`**：与 v34/v35/v36/v46 一致，单列单迁移 + 单列 guard；把新列写进 `SCHEMA_SQL` 会让新库启动 duplicate column，合并成一条迁移会在「半列库」上崩溃。
9. **`public/sw.js` 三条加固与字面锚点**：`install` 用 `event.waitUntil(self.skipWaiting())`；`showNotification` 挂 `.catch` 并包进 `event.waitUntil`；`notificationclick` 仅允许同源 http(s) 跳转（否则回落 `"/"`）并接住 `client.navigate()` 异常。必须保留 `tests/push-channels.test.ts:242-249`（`public/sw.js` 用例）的全部字面锚点（`pushsubscriptionchange`、`pushManager.subscribe(`、`/api/push/subscribe`、`function b64url(`、`b64url(p256dh), auth: b64url(auth)`）。
10. **偏好回显只读且归属受控**：`GET /api/push/preferences` 只读、`Cache-Control: no-store`、限流 local 300/60s 非 local 60/60s、endpoint 白名单校验、已绑定他人返回 403、未登记返回 `exists:false`；保存 action 错误码 `pref` / `pref-missing` / `pref-owner` / `rate`，成功 `ok=pref`（详见 §偏好回显与错误码）。
11. **规则语义**：多条用户规则是「或」关系；暂停单条只是该条不再命中；要彻底静默需暂停/删除全部规则或关闭浏览器推送；删掉最后一条规则会恢复全量接收（详见 §规则语义）。
12. **错误分类决定是否自动停用**：厂商业务码非 0 即失败；只有致命业务码与 HTTP 401/403/404（以及 Web Push 401/403）自动停用通道，其余只累加 `fail_count`（详见 §错误分类与自动停用）。

## 错误分类与自动停用

- **厂商业务错误**：钉钉/飞书/企微 HTTP 200 但业务码非 0 视为失败并写 error 日志；业务码字段：钉钉/企微取 `errcode`，飞书取 `code` 或 `StatusCode`。
  - 致命（自动停用通道，`bumpPushFail(id, true)` 置 `enabled = 0` 并累加失败计数）：钉钉 `310000` / `300001` / `40001` / `40014` / `42001`；飞书 `19021` / `19024` / `99991663` / `99991664`；企业微信 `93000` / `40001` / `40014` / `42001`。
  - 其余非 0 业务码非致命，只累加 `fail_count`，不自动停用。
- **HTTP 错误**：`401` / `403` / `404` 致命并自动停用通道；`408` / `429` / `5xx` / 超时 / 网络错误非致命，只累加 `fail_count`。
- **Web Push**：`401` / `403` 判 `authFailed` 致命（抛「Web Push 鉴权失败…」触发停用，不删订阅）；`404` / `410` 只按 `endpoint + p256dh + auth` 精确删除该订阅，且非致命（不会因此停用通道）。

## 静默跳过与日志语义

- **采集分发（`dispatchPost`，带 `post`）**：Web Push 全部订阅被用户规则、免打扰或合并窗口跳过时 `delivered = 0`（`attempted` 可为 0），以及没有任何订阅时，不抛错、不记 ok 日志、不写 `push_logs`（避免污染通道级 `getRecentPushedPosts` 的合并依据），也不累加 `fail_count`。
- **有订阅送达才记 ok**：`delivered > 0`（即使部分订阅失败）才记 ok 日志；真正失败（有尝试且全部失败，或外部通道返回错误）才写 error 日志并按 §错误分类与自动停用 处理。Web Push 结构化结果的 ok 日志 `detail` 前置并入 `{ delivered, attempted, failed, skipped }`（再保留 `title` 与 `push_channel_ms`，整体仍受 300 字符截断）；`failed > 0` 时额外 `console.warn(JSON.stringify({ event: "webpush_partial_failure", delivered, failed, attempted, skipped }))`。外通道（void 结果）`detail` 仍是 `{ title, push_channel_ms }`。
- **通道级合并按秒**（2026-12-31）：`dispatchPost` 的 SQL `since` 改用 `stampSecondsAgo(policy.mergeWindowSec)`（不再 `Math.ceil` 到分钟，最多避免多抑制 59 秒），窗口判定用 `isWithinMergeWindow(createdAt, nowMs, windowSec)`（`parseStamp` 站点时区，闭区间 `now - created <= windowSec*1000`，非法/空/窗口 ≤0 为 false）；`findRecentSimilarPush(..., nowMs?)` 仅在列表项带非空 `created_at` 时校窗口，旧调用（不带 `created_at` 的用户级缓存）行为不变。
- **同一线报不因 cjx8 替换二次推送**：入库 cjx8 替换分支删除旧帖前查旧帖 `push_logs`（`replacementHadPushLogs(deleteIds)`），旧帖已推送过则本次跳过 `dispatchPost`（入库照常，旧帖否则会连带清掉 `push_logs` 后再推新帖造成重复）；旧帖从未推送过则照常推新帖。
- **测试通道（`testChannel`，无 post）**：绕过用户规则、免打扰与合并窗口，保持「点测试必达」；Web Push 没有任何可发送订阅时点测试报「没有已订阅的浏览器」。
- **测试日志不参与合并**：测试只写 `post_id = 0` 的日志，`getRecentPushedPosts` 只取 `status='ok'` 且 `post_id > 0` 的记录。

## 偏好回显与错误码（`/settings/notify`）

- **回显 API**：`GET /api/push/preferences?endpoint=<订阅 endpoint>`（`src/app/api/push/preferences/route.ts`），只读、所有响应（含错误分支）带 `Cache-Control: no-store`；限流 local 300 次/60s（键 `push-pref-get:__global`）、非 local 60 次/60s，超限返回 `429`；endpoint 走与订阅同一份厂商白名单校验，缺失或非法返回 `400`；已绑定他人返回 `403`；未登记返回 `{ ok: true, exists: false, prefs: { quietStart: "", quietEnd: "", mergeWindowSec: 0 } }`；已登记返回 `{ ok: true, exists: true, prefs: { quietStart, quietEnd, mergeWindowSec } }`（不回传任何订阅密钥材料）。
- **组件回显**：`src/components/push-preferences.tsx` 用 `navigator.serviceWorker.getRegistration()` 取当前注册（无订阅时用 `getRegistration()` 而非 `serviceWorker.ready`，避免未注册 SW 时永久等待），再取 `pushManager.getSubscription()` 的 `endpoint`，调上述 API 回显当前浏览器订阅的免打扰/合并窗口后再保存；`exists:false` 时提示「尚未在服务端登记」、403 时提示「已绑定其他账号」，不渲染可编辑表单。
- **保存 action（`savePushPreferencesAction`）错误码**（跳回 `/settings/notify?error=<code>`）：
  - `pref`：输入不合法（endpoint 不在白名单、免打扰单边填写/起止相同/格式非法、合并窗口非法等）。
  - `pref-missing`：订阅未登记或已失效（`updatePushSubscriptionPreferences` 返回 `false`）。
  - `pref-owner`：该订阅已绑定他人，不能修改。
  - `rate`：超过限流，与用户规则桶独立的 20 次/小时桶（键前缀 `push-pref:`）。
  - 成功后跳回 `/settings/notify?ok=pref`，页面提示「推送偏好已保存」。

## 规则语义（用户级推送规则）

- 多条用户规则是「或」关系：命中任意一条即推送；没有任何规则时收全站（兼容老订阅者）。
- 暂停单条规则只是该条不再命中，其它规则照常生效；暂停全部规则后没有任何规则命中，该用户不再收到新帖推送（分发读取规则必须包含已暂停规则）。
- 要彻底静默：暂停或删除全部规则，或直接关闭浏览器推送（删除订阅）。
- 删掉最后一条规则会恢复全量接收（规则为空 = 收全站）。
- 规则只作用于自己的浏览器订阅；站长通道的过滤条件（`channelSlug` / `keywords` / `minPrice`）叠加在用户规则之上，两层都命中才推送。

## 能力边界与残量（2026-12-31）

- **生产通道现状**：仅建了 Web Push 通道（enabled）；其余 5 个站长通道（Bark / ntfy / 钉钉 / 飞书 / 企微）未建。
- **邮件触达**：每日精选邮件已确认订阅 0（`digest_runs` 记为 `no-subscribers`）。
- **匿名订阅凭证**：匿名订阅的 `endpoint` 即能力凭证，持有者可修改该订阅偏好；已有 20 次/小时限流桶（`push-pref:`）兜底。
- **用户级合并缓存仅进程内**：挂 `globalThis`，上限 500、TTL 1h，多实例/重启不共享；偏好真值仍以数据库列为准。
- **测试推送不受免打扰/合并限制**：有意的「测试必达」取舍，后台点测试或 `/api/push/test` 都会真实发出，不会因当前处于免打扰时段而跳过。
- **后台新增通道**：校验失败仍静默 return（无错误提示），配置填错时页面不会提示原因，需自查 `config` 格式。
- **后台暂无订阅者手动清理入口**：失效订阅在发送失败（Web Push 404/410）时自动精确删除。
- **`deploy/digest-cron.sh` 默认 `SITE_URL=https://xianbaoju.com`**（2027-01-02 收口）：与其余三份 digest cron 一致；如需临时回退可用 `DIGEST_SITE_URL` 覆盖，`tests/backup-drill.test.ts` 静态护栏锁定四份脚本默认 https。
- **`/api/push/test`**：对 `webpush` type 会向全部订阅者发测试且无限流，属既有残量（仅持 worker token 可调用）。

## 已知坑

- **SQLite 本地时间与站点时区偏差**：`date('now','localtime')` 跟随容器/系统 TZ，与站点时区 `Asia/Shanghai`（及 `TZ_OFFSET` / `SITE_TZ` 覆盖）可能不一致；任何时段判断都不要用它替代 `stamp()` / `hhmm()`。
- **用户级合并缓存仅进程内有效**：缓存挂 `globalThis`（满足 no-module-level-mutable-cache），重启、多进程或多实例间不共享，也不是持久化偏好真值；偏好真值以数据库列为准。
- **多通道各自独立合并**：合并窗口按通道隔离，同一条消息在 A、B 两个通道各自独立计算，不会跨通道合并或共用缓存；通道 config 中的 `mergeWindowSec=0` 只关闭该通道的合并。
- **静默跳过不写 `push_logs`**：通道级合并依据 `getRecentPushedPosts` 只读 `push_logs` 的 ok 记录，Web Push 被全量跳过时若误记 ok 会让通道级合并把「没真正送达」的消息当作已推。
