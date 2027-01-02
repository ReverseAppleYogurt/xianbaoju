# 防采集加固（边缘限流与封禁，2026-12-31 起）

## 入口

- 本功能**全部在服务器侧**（nginx + fail2ban），不在仓库运行时代码；仓库不渲染任何限流语义，应用层限流见 `src/proxy.ts`（crawl/pv-bot/sec 桶）与 `src/lib/captcha.ts`（交互路径数学验证码）。
- nginx：`/etc/nginx/conf.d/xianbaoju-limits.conf`（limit_req_zone 定义，http 上下文）+ `/etc/nginx/sites-available/xianbaoju`（location 应用点，公网 80 与 443 两个块都要挂）。
- fail2ban：`/etc/fail2ban/jail.d/xj-429-abuse.conf`（429 滥用，maxretry=5/600s 封 2h）、`/etc/fail2ban/jail.d/80-antiscrape.conf`（xj-search-flood：/search 慢速刷，maxretry=60/600s 封 1h）、`/etc/fail2ban/filter.d/xianbaoju-search-flood.conf`。
- 备份：`/srv/xianbaoju/.deploy-backup/20261231-180815-antiscrape/`（limits/site/filter/jail 四份原文件）。

## 命令

```bash
ssh -i ~/.ssh/1.pem ubuntu@43.143.21.3
sudo nginx -t && sudo systemctl reload nginx     # 改 nginx 后必须 -t 再 reload
sudo fail2ban-client reload && sudo fail2ban-client status xj-search-flood
# 行为探针（只读）：
bash /tmp/xbj-deploy/antiscrape-probe.sh         # 单发 200 / robots / health / SSE
bash /tmp/xbj-deploy/antiscrape-burst.sh         # 并发 40 → 期望超 burst 后 429
```

## 限流矩阵（2026-12-31 落地；2027-01-02 调 limit_conn）

| 路径 | zone | rate | burst | 说明 |
| --- | --- | --- | --- | --- |
| `^~ /api/feed` / `^~ /api/rank` / `^~ /api/suggest` | `xbj_api` | 1r/s | 20 nodelay | RSS 客户端轮询与真人远低于此阈值；/api/feed/stream 更长前缀仍走 xbj_sse |
| `= /search` | `xbj_search` | 6r/s | 15 nodelay | 真人不会持续 6r/s；慢速刷拿 200 由 fail2ban 兜底 |
| `= /rss.xml` | `xbj_rss` | 1r/m | 2 | 既有 |
| SSE/worker/static/img/feedback | 各专用 zone | — | — | 既有 |
| 其余页面 | `xbj_page` | 30r/s | 150 | 既有 |

**2027-01-02 limit_conn 放宽（卡顿轮，rate/burst 与 fail2ban 防爬语义一字未动）**：`/api/feed`、`/api/rank`、`/api/suggest` `limit_conn xbj_conn` 6→10；`/api/feed/stream` 6→12；`= /feedback` 4→8。原因：SSE 长连接与 `/api/feed` 轮询共用同一 `xbj_conn` 计数，多标签页真人（每页 1 条 SSE + 10s 轮询）会顶满 6 连接，把 `/api/feed`、`/api/feed/stream`、`/feedback?_rsc` 挤成 429（当日 `120.35.245.82` 实锤 3 条，error log `limiting connections by zone "xbj_conn"`）。防滥用第一道闸仍是应用侧 `MAX_SSE_PER_IP=6`（超出 503 → 前端轮询兜底）；`/api/worker/` 与 `/rss.xml` 的 4 保持不变。服务器备份：`/srv/xianbaoju/.deploy-backup/20270102T152801Z-lag-limit-conn/xianbaoju.bak-20270102T152801Z`。仓库模板 `deploy/nginx.conf` 已同步（并补齐漂移的三个 `/api/*` location；geo conf 等其余漂移仍在，见不变量 5）。

封禁链：nginx 429 → fail2ban `xj-429-abuse`（5 次 429/600s → 封 2h）；/search 慢速刷（拿 200 不触发 429）→ `xj-search-flood`（60 次/600s → 封 1h）。

## 不变量（改动前必读）

1. 两个公网 server 块（listen 80 非 default 与 listen 443）的专用 location 必须成对存在；**`listen 80 default_server` 内部块不加任何限流**（/api/health 与蓝绿部署探针走内部 80，限流会让部署验收假红）。
2. `/api/feed/stream` 是比 `^~ /api/feed` 更长的前缀，SSE 必须保持独立 location 与 `xbj_sse` zone，不得被 xbj_api 污染（SSE 长连接会被 1r/s 误杀）。
3. `ignoreip`（用户 IP 125.79.167.159 + 12 个 GitHub runner + 回环）在 80-antiscrape.conf 与 xj-429-abuse.conf 必须保持一致；改 runner 基线时两处同步。
4. robots 主动放行 `/api/feed /api/rank /api/suggest`（合规爬虫通道）不变；限流只是速率约束不是路径封禁，合规爬虫 1r/s 足够。
5. 服务器 nginx 与仓库 `deploy/nginx.conf` 模板漂移是既定事实（geo conf、limits 亦有服务器侧增量）；重跑 `deploy/setup-server.sh` 会覆盖本配置，动手前必须先备份合并。

## cjx8 数据保护（应用层机读出口，2026-12-31）

cjx8.com 站长要求防止其官方接口提供的数据被二次采集。口径（用户确认「挡机读出口」）：**页面照常展示，批量机读出口剔除 cjx8 源帖**。

- 判据：`src/lib/dedupe-cjx8.ts` 的 `CJX8_SOURCE_EXCLUDE_SQL`（SQL 层，LIKE 锚定 `://cjx8.com/post/`，fail-closed 允许过删）与 `isCjx8SourceUrl`（JS 层，严格锚定 `/post/<数字>`）。
- 剔除面：`/rss.xml`、频道 `/c/[slug]/rss.xml`、`/api/feed`（listNewer 恒剔除）、`/api/feed/stream`（ingest publish 前闸门）、`/api/rank`（rankPosts 开关）、`facts.json`、`/llms.txt` 与 `/llms-full.txt`（AI 引用清单，Validator 补验拦出的漏点）。
- 保留面：页面列表/热榜/详情/sitemap（SEO）不剔除；`listPosts`/`rankPosts` 的 `excludeCjx8` 开关默认 false，只有机读出口显式开启，且开关进缓存键（`nc` 位）防缓存串读。
- 测试：`tests/cjx8-source-guard.test.ts` 4 例（SQL 谓词真值 + 接线契约 + 真实查询 total 同口径），经 migrations-expiry side-effect import 挂载。

## 已知坑

- PowerShell 行内 `$(seq ...)` 会被外层 PS 解析导致远端 for 循环消失——复杂探针一律落 `.sh` 文件 scp 上去执行（先 `sed -i 's/\r$//'` 清 CRLF）。
- 脚本对 server 块做行级插入时，删除/插入后必须**基于当前行重算块边界**再定位下一个块；用删除前的索引继续定位会把第二组插回 default 块（本次 fix1 犯过，fix2 修正）。
- 429 由 nginx 直出，access log 行路径可与后端无关；排查看 `'" 429 '` 的路径分布即可判断命中了哪个 zone。
- 「真人验证码」对公开 API/RSS 无效（RSS 客户端不执行 JS、爬虫不解题），等效方案就是本页的 429 + 封禁；第三方挑战（Turnstile 等）需要站长账号，留作可选项未实施。
