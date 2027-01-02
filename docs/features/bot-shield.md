# bot-shield（行为层自动识别拦截伪装爬虫与高频机器访问）

行为层防线：在 nginx UA 硬拦截与 robots.txt 之下、页面路由之前，识别「伪装成真浏览器的脚本抓取」与「高频机器页面访问」，enforce 命中返回 403 + Retry-After。

## 入口

- 判定纯函数：`src/lib/bot-shield.ts`（不 import db / next/server，状态挂 `globalThis.__zhxbBotShield`，可被 node:test 直接断言）
- 接线点：`src/proxy.ts` 的 `proxy()` —— admin 闸门分支之后、postId 校验之前调 `evaluateBotShield`；`block` 走 `recordSecEvent`（信号 `bot_shield_forged` / `bot_shield_rate`）+ 403 + Retry-After，`observe` 只记 sec 事件放行
- 回归测试：`tests/bot-shield.test.ts`（登记在 package.json `test` 清单）

## 命令

| 命令 / env                  | 默认      | 说明                                                        |
| --------------------------- | --------- | ----------------------------------------------------------- |
| `BOT_SHIELD_MODE`           | `enforce` | 三态：`off` 恒放行 / `observe` 只记事件不拦 / `enforce` 拦截；非法值回退 enforce |
| `BOT_SHIELD_DOC_LIMIT`      | `60`      | 60s 滑动窗内页面请求阈值（第 61 次触发封禁）；非法值回退默认 |
| `BOT_SHIELD_DOC_WINDOW_MS`  | `60000`   | 滑动窗宽度；非法值回退默认                                  |
| `BOT_SHIELD_BAN_MS`         | `600000`  | 触发高频后的封禁时长；非法值回退默认                        |
| `BOT_SHIELD_MAP_CAP`        | `10000`   | docHits / bans 两张 Map 的容量上限，满时 LRU 淘汰且保留当前 key |

## 不变量（改动前必读）

- 放行组豁免先于一切拦截：UA 命中 `AI_ALLOW_GROUPS` + `GEO_SEARCH_CRAWLERS`（带 token 边界的精确包含，防 `NotGooglebot` 类伪造串白拿）、或 ip 为 `local` / 命中 `ADMIN_ALLOWED_IPS`（复用 `isExcludedStatIp`），恒放行——先豁免再判伪造/高频，顺序不能倒。
- 真人 Safari / Firefox 不命中伪装判定：指纹要求 UA 同时含 `Chrome/<数字>` 与 `like Gecko` 且缺 `sec-fetch-mode`；真实 Chromium 系浏览器（Edge/微信/WebView）必带该头。
- 只对 GET/HEAD 做行为判定；POST 等一律放行（由各自接口的限流管）。
- 高频只数真实页面路由：复用 `isKnownPageRoute` 白名单，`/api/*`、静态资源、`?_rsc` 预取与 RSC 头信号（`isRscOrPrefetchRequest`）不计入窗口。
- 状态挂 `globalThis`（`__zhxbBotShield`：docHits / bans 两张 Map），`resetBotShieldForTests()` 仅供测试清空；`nowMs` 必须可注入（禁止判定函数内部 `Date.now()`），测 59_999/60_000 边界不 sleep。
- 禁录边界：不拦 curl/wget/python 等非浏览器 UA（robots + nginx 层管）、不按 IP 段/国家拦、NAT 共享阈值取宽（默认 60 次/60s 远高于真人翻页速度）。

## 已知坑

- 封禁（bans）与窗口（docHits）都是**进程内存态**：重启清零、多实例不共享；要做到跨重启/多实例一致需换 PG / Redis，不能靠加内存条解决。
- 伪造 UA 主动带上放行组真 token（如完整含 `Googlebot`）会白拿豁免——接受该 residual，与 nginx 精确 UA 口径一致（攻击者拿到的是放行而非加锁，不算安全漏洞）。
- observe 模式下状态照常更新（含封禁置位）：切回 enforce 后已封禁 IP 立即生效，灰度期要预期这一跳变。
- 新增页面路由必须登记进 stat-collect 的 `STATIC_PAGE_ROUTES`，否则该页不计入高频窗口（放行方向 fail-open，不会误杀）。
