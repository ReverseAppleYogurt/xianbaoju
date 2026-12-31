# cjx8 官方接口：实际请求规范（以代码为准）

> 用途：仓库里没有上游正式文档时，这份文件是「我们实际怎么请求」的唯一口径；
> 等 cjx8 提供正式文档后，按第 7 节逐项对账，差异写回本文件。
> 代码入口：`src/lib/fetchers-openapi.ts`、`src/lib/openapi-parse.ts`、`deploy/worker-fast-cron.sh`。
> 最后核对：2026-11-14（修复游标回退与超窗补采之后）。

## 1. 端点与鉴权

| 项 | 值 |
|---|---|
| 端点 | `https://cjx8.com/openapi/post` |
| 方法 | `GET`（带 query） |
| 鉴权 | `token=<CJX8_OPENAPI_TOKEN>`，只从服务端 `.env.local` 读取；预览（`source.id=0` / dryRun）缺省时**零请求返回 `[]`**，真实源缺失时**直接报错**「未配置 CJX8_OPENAPI_TOKEN，官方接口未采集」（不再静默成功） |
| 请求头 | `User-Agent: Mozilla/5.0 … Chrome/126`、`Accept: application/json`、`redirect: manual` |

## 2. 参数

| 参数 | 必填 | 说明 |
|---|---|---|
| `token` | 是 | 上游令牌；错误信息里会 `scrub()` 成 `token=***` 再落库 |
| `minute` | 是 | `YYYYMMDDHHmm`（Asia/Shanghai，固定 +8，不依赖容器 TZ）；只取「当前分钟 - 1」 |
| `category_id` | 否 | 逗号分隔纯数字；留空 = 不限分类（当前配置留空，全量入库） |

`limit` 不在 query 里，是本地对返回数组的截断（最多 50）。

## 3. 频率与通道

- 快通道：`deploy/worker-fast-cron.sh` **每分钟** 1 次 `POST /api/worker/run {"onlyOpenapi":true}`，只跑 `url` 含 `/openapi/` 的源。
- 主通道：`deploy/worker-cron.sh` 每 5 分钟，**排除** `/openapi/` 源，避免同一批 URL 重复抓。
- 单实例 + 两把独立 flock（`worker-main.lock` / `worker-cjx8.lock`）。
- 生产 `DISABLE_SCHEDULER=1`，容器内调度器不跑；开发机也必须设 `DISABLE_SCHEDULER=1`，否则会与生产双份请求。

### 3.1 评论回访已停用（2026-11-18，勿再加回）

openapi 返回**不含评论**，本站在 `ingest.ts` 曾于每条新帖入库后回访 `/post/<id>` 抓 `.comment-item` 补评论——这被 cjx8 判为「接口已给全还乱请求」并投诉。现已停用：

- `ingest.ts` 的实时回访由 `CJX8_COMMENT_SYNC === "1"` 门控，**默认关闭**并打 `cjx8_comment_sync_skipped` 审计日志。
- 唯一 HTTP 出口 `fetchCjx8Comments()` 顶部加全局熔断 `CJX8_DETAIL_FETCH_DISABLED === "1"`，对实时回采与人工 `backfillComments` 一起生效；线上设 `1` 即彻底零 `/post/` 请求。
- **禁止**再给 `backfillComments` 加 cron（历史 `BUG经验录.md` 21.4 的旧建议已作废）。

代价：cjx8 新帖不再有新评论入库（详情页显示旧评论或 0 条）。这是为满足上游合规要求接受的必然取舍。

## 4. 游标与补采

- 游标键：`channels_meta.openapi_cursor:<sourceId>`（本源专用）。
- **不再回退**到早期全局键 `openapi_cursor`（2026-11-14 修复：全局键可能指向数天前，导致每轮补 20 个历史分钟）。
- 补采：从游标之后取「连续前缀」，每轮最多 `catchupMax=20` 分钟。
- 游标落后 > `MAX_LOOKBACK_MIN=180` 分钟：只拉目标分钟，并打印 `openapi_cursor_jump` 告警，不再无限补历史。
- 单轮预算 `TICK_BUDGET_MS=20s`；单请求超时 `12s`。

## 5. 失败处理

| 情况 | 行为 |
|---|---|
| 瞬时失败（超时 / 5xx / 非 JSON） | 保留游标，记录 `openapi_partial_fail`，本轮返回已抓条目，下一轮重拉 |
| 同一分钟连续失败 5 次 | 跳过该分钟并推进游标，打印 `openapi_minute_skipped` |
| 400 | 视为永久跳过该分钟（minute 超出 7 天窗口或格式非法） |
| 整轮 400 且零数据 | 抛错，不静默推进游标 |
| 401 / 403 | **鉴权失败**：不写 `openapi_fail:*`、不跳过分钟、**不推进游标**，立即中止本轮并抛「官方接口鉴权失败（HTTP 401/403）：检查 CJX8_OPENAPI_TOKEN」，写入 `source_runs.error`；恢复 token 后自动从原游标续采 |
| 429 | **限流退避**：读 `Retry-After`（秒；缺失/非法默认 60s，上限 300s），写 `channels_meta.openapi_cooldown_until:<sourceId>` = 当前时间 + 冷却秒数（`stamp()` 即站点时区 `YYYY-MM-DD HH:mm:ss`，读取用 `parseStamp` 比较，跨进程生效）；**不写 `openapi_fail:*`、不推进游标**；打印 `openapi_rate_limited`；保留本轮此前已成功飞到的条目并返回，冷却期内再调用直接返回 `[]`（零请求，可打印 `openapi_cooldown`），到期后从原游标续采。dryRun 不写冷却键 |
| 成功 / 跳过后 | **删除** `openapi_fail:<sourceId>:<minute>` 键（不再写 `0`，避免 `channels_meta` 膨胀）；冷却键到期后读取时顺手删除 |

## 6. 返回结构（实测）

顶层是数组，或 `{ data: [...] }`；每条至少含：

| 字段 | 用途 |
|---|---|
| `id` | 拼 `/post/<id>` 站内链接 |
| `title` | 标题（截 200 字） |
| `content` | HTML 正文；抽图（≤9）后转纯文本（≤4000 字），保留 `<a href>` 明文 |
| `category` / `category_id` | 分类名 / 数字分类 |
| `platform` | 平台（淘宝/京东/拼多多…） |
| `user` | 作者 |
| `created_at` | 发布时间；无法解析时回落到抓取时间 |

实测样例：`artifacts/cjx8-openapi-*.json`；字段分析：`artifacts/cjx8-openapi-analysis.json`。

## 7. 与 cjx8 正式文档对账清单（待文档到位）

逐项确认并在本表打勾：

- [ ] 端点与 HTTP 方法是否一致
- [ ] `token` 是 query 还是 header；是否允许长期令牌
- [ ] `minute` 格式/时区/允许回溯窗口（当前按 7 天）
- [ ] `category_id` 语义（单值/多值/是否允许空）
- [ ] 频率上限（是否允许每分钟 1 次；是否按 token 或 IP 限）
- [ ] 是否要求特定 `User-Agent` / `Referer` / 来源标识
- [ ] 返回结构（数组 vs `data` 包装）与错误码（400/401/429 的 body）
- [x] 429 时的退避要求（2026-12-31 已实现：按 `Retry-After` 冷却，默认 60s、上限 300s，冷却期内零请求；键 `channels_meta.openapi_cooldown_until:<sourceId>`）

## 8. 变更记录

- 2026-11-14：修复「回退全局游标 → 每轮补 20 个 11-09 历史分钟 → 持续 403」；增加 `MAX_LOOKBACK_MIN` 跳变保护；成功/跳过后删除失败键。证据：`_task3_localdb.txt`、`_task3_probe2_*.txt`。
- 2026-12-31：加固失败分类：`CJX8_OPENAPI_TOKEN` 缺失时真实源抛错（预览/dryRun 仍零请求返回 `[]`）；401/403 不写失败计数、不推进游标并抛错；429 按 `Retry-After`（默认 60s、上限 300s）写 `openapi_cooldown_until:<sourceId>` 冷却键，冷却期内零请求，保留本轮已抓条目。测试：`tests/openapi-hardening.test.ts`。
