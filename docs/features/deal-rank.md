# 最划算榜与 QQ 群日报

## 入口

- 页面：`/deal-rank`（展示近 24h 折扣榜）。
- API：`/api/deal-rank`，返回 `{ window: "24h", items }`；`Cache-Control: no-store`。
- cron：北京时间每天 17:00 由 `/etc/cron.d/xianbaoju-discount-digest` 调 `deploy/discount-digest-cron.sh`，在 web 容器内执行 `discount-digest/send-discount-digest.mjs`，把榜首「标题 + 可点击链接」推到线报局 QQ 群（生产当前 `channel=onebot`；Qmsg 配置合法时仍优先 Qmsg 纯标题、失败回退 OneBot）。

## 命令

```bash
# 单测（折扣排序/清洗相关用例；本轮已单独跑 tests/discount-rank.test.ts 19/19 通过）
npm test

# 容器内 dry-run：只看候选与待发文本，不发送、不写幂等标记
cd /srv/xianbaoju
ACTIVE=$(cut -d'|' -f1 /var/lib/xianbaoju/bluegreen.active)
docker exec -w /app -e DB_PATH=/app/data/zhxb.db -e SITE_URL=https://xianbaoju.com "$ACTIVE" \
  node --experimental-strip-types discount-digest/send-discount-digest.mjs --dry-run

# 真实发送并覆盖当日幂等标记（仅配置完成后手动验收或排障用）
docker exec -w /app -e DB_PATH=/app/data/zhxb.db -e SITE_URL=https://xianbaoju.com "$ACTIVE" \
  node --experimental-strip-types discount-digest/send-discount-digest.mjs --force

# 榜单 API
curl -sS https://xianbaoju.com/api/deal-rank
```

宿主侧也可用 `DRY_RUN=1` / `FORCE=1` 调 `deploy/discount-digest-cron.sh`；容器内默认真实发送（cron 依赖此行为），只有显式 `--dry-run` 才空跑，`--force` 忽略当日幂等。容器内命令必须显式 `-e SITE_URL=https://xianbaoju.com`（Qmsg 路径不需要链接，但 OneBot 路径要用它拼 `${site}/go/${linkId}` 或回落 `${site}/p/${postId}`；站点须 `http(s)://` 开头且无空白/控制字符/query/hash）。推送日志：`/var/log/xianbaoju-discount-digest.log`。

## 不变量（改动前必读）

1. **按通道分叉文案**：Qmsg 路径仍用 `buildDiscountMessage(first.title)`（内部复用 `formatQmsgTitle()` 清洗，输出 `线报局今日最划算：${清洗后标题}`，Qmsg 3.0 禁 URL/IPv4/连续 ≥6 数字且按码点截 200）；OneBot 路径用 `buildDiscountDigestMessage(first.title, siteUrl, linkId, postId)`，输出 `线报局今日最划算：${标题}\n${链接}`：标题清控制字符/折叠空白、按码点上限 `DIGEST_TITLE_MAX_CHARS=1000`（超出则截断并补 `…`），**不再沿用 Qmsg 的 URL/IPv4/长数字剥离与 200 字截断**；链接优先 `${site}/go/${linkId}`（来自 `provider<>''` 且 `is_broken=0` 的 `affiliate_link_id` 子查询），无推广链时回落 `${site}/p/${postId}`。17:00 定位是信息播报，**与 19:00「无推广链则跳过、绝不发 `/p/`」口径有意区分**；两条路径都不发正文、图片、群号，链接原样拼接不做 URL 编码。
2. **只发有可解析原价与券后价的第一名**：候选集为近 24h、`status=published`、未高置信过期、`invalid_score < INVALID_HIDE_SCORE` 且最多 20000 行；榜首只由 `rankByDiscount(rows, 1)` 决定。脚本不得自己再写一套价格解析/排序。
3. **当日幂等**：键为 `discount_digest:sent:<Asia/Shanghai 的 YYYY-MM-DD>`，写在 `channels_meta`；已有且非 `--force` 必跳过。只有实际发送成功才写标记：Qmsg 返回 `success: true` 且拿到有效 `msgId`，或回退 OneBot 后返回 `status=ok`/`retcode=0` 且拿到有效 `message_id`；值为 JSON，含 `channel`/实际 id（`msgId` 或 `messageId`）/`title`/`postId`/`linkId`/`stamp`（无推广链、走 `/p/${postId}` 回落时 `linkId` 键省略，等价 0）。双通道都失败则退出 1，不写标记。
4. **北京时间 17:00**：cron.d 用 `CRON_TZ=Asia/Shanghai`；脚本取日期也显式指定 `Asia/Shanghai`。脚本用 `flock` 防重入，拿不到锁退出 0。
5. **凭证不落日志**：`QMSG_KEY` 与 `ONEBOT_TOKEN` 都只从服务端 `process.env` 读取，不进代码、不进日志、不进 `docker exec -e`，错误返回只给脱敏文案；Qmsg 响应必须用 `success` 判断，`data` 是 `msgId` 不是成功标志，OneBot 响应必须同时校验 `status=ok`/`retcode=0` 与有效 `message_id`。Qmsg 配置缺失或发送失败时回退 OneBot，仅 OneBot 时直走；双通道配置均不可用且非 dry-run 才返回退出码 2。

## 已知坑

- Qmsg 3.0 明确禁止 URL、IPv4 地址、长度 ≥ 6 的连续数字串，不是「建议移除」；`formatQmsgTitle()` 必须清洗，清洗后为空就跳过。群必须先在 Qmsg 控制台添加并完成绑定，否则接口会失败；同一 key 限每 3 秒 1 次、每日 500 次，消息最长 1800 字符。
- `.env.example` 在本次 writeAllow 之外，不能写；`QMSG_KEY` / `QMSG_GROUP`（可选 `QMSG_API_BASE`，仅允许 `qmsg.zendee.cn` 及其子域，防 key 外泄）只写进生产 `/srv/xianbaoju/.env.local`，步骤与验收见 `docs/人工待办.md`。仅改环境变量本可 `up -d` 重启，但本轮 Dockerfile 新增了 COPY（镜像内需要新脚本与 `src/lib`），首次上线必须 `docker compose --env-file .env.local up -d --build`。
- `/etc/cron.d/xianbaoju-discount-digest` 由 `deploy/setup-server.sh` 生成；手工改过会被下次重跑 setup-server.sh 覆盖，改脚本本体或 setup-server.sh 的 cron 块，不要只改 crontab。
- 镜像必须同时复制 `deploy/digest/`、`deploy/discount-digest/` 与 `src/lib/`：日报脚本在容器内 import 四个 `src/lib/*.ts` 纯函数，而 standalone 产物不含 `src/`；任一 COPY 漏掉 cron 都会 `ERR_MODULE_NOT_FOUND`。本地 8 项门禁不覆盖容器内路径，必须在容器内跑一次 `--dry-run` 才算验收。
- `QMSG_*` 与 `ONEBOT_*` 均不可用（缺失或格式非法）时，真实发送返回退出码 2（不静默成功），日志会写明双通道配置不可用；仅缺 `QMSG_*` 但有合法 `ONEBOT_*` 时直走 OneBot，Qmsg 配置存在但发送失败时回退 OneBot；两条通道都发送失败返回退出码 1 且不写幂等标记。dry-run 无凭证仍可验证选品与文案。
- 文本显式到手价优先于库内 `price`（用户选定的口径）。若正文推荐位混入别的商品「券后价」而库内价不同，可能选错价；发现后由后台撤下或修数据，不要改成用库内价覆盖文本价。
- `src/lib/discount.ts` 由另一 agent 按 `rankByDiscount(rows, limit?) -> RankedDeal[]` 接口提供；本轮该文件已落地，`tests/discount-rank.test.ts` 19/19 通过。本地未读生产 `data/**` 跑脚本 dry-run，容器内 dry-run 与真发仍按 `docs/人工待办.md` 验收。
- 2026-12-09 故障：生产 `.env.local` 只有 `ONEBOT_*`、缺 `QMSG_KEY/QMSG_GROUP`，当时脚本在配置分支直接 `return 2`，日志显示 `QMSG_KEY / QMSG_GROUP 未配置或格式不合法`。这不是 Qmsg 业务失败，也不进入发送/幂等；补配置后必须 `docker compose --env-file .env.local up -d` 重建容器。已实现 OneBot 回退，待部署后真机验收（本轮改动尚未提交、未部署，不能据此认为生产 17:00 已恢复）。详见 `docs/BUG经验录.md` 第九十五章。
- **改 `deploy/discount-digest/*.mjs` 不会随 CD 上线**：CD 归档包按安全策略排除顶层 `deploy/`，而 `src/lib` 会随包更新（与 `docs/features/low-price.md:78` 同坑）。本轮同时改了 `affiliate_link_id` 子查询与 `src/lib/qq-notify.ts`，只等 CD 会形成「新 `qq-notify.ts` + 旧脚本」漂移。正确流程：备份 `/srv/xianbaoju/deploy/discount-digest/send-discount-digest.mjs` 到 `/srv/xianbaoju/.deploy-backup/<时间戳>/` → `scp`/`sudo install -D -m 644` 覆盖 → `docker compose --env-file .env.local up -d --build` 重建容器 → 容器内带 `-e SITE_URL=https://xianbaoju.com` 跑 `--dry-run` 验收（有推广链时看到 `/go/<linkId>`，无推广链时看到 `/p/<postId>`）。回滚即把备份文件覆盖回去再 rebuild。
- **源数据标题自带 `…` 属入库上游截断**：2026-12-28 生产只读核对，12-28 帖 `621524` 的 53 字标题本身就带 `…`（12-26 帖 `588402` 有 tb 链 `879398`、12-27 帖 `600809` 有 tb 链 `901479`、12-28 帖 `621524` 只有 `provider=''` 的原链 `937306`）。日报只负责把上限放到 `DIGEST_TITLE_MAX_CHARS=1000`、不再做 Qmsg 式二次截断；标题文字本身要改须到采集/入库上游。
- **Qmsg 配置存在时仍走无链接文案**：`QMSG_KEY`/`QMSG_GROUP` 合法时优先 Qmsg，`buildDiscountMessage(title)` 受 Qmsg 3.0 禁 URL 约束，发的是纯标题；只有 Qmsg 缺失或发送失败回退到 OneBot（生产 2026-12-28 实测 `channel=onebot`）才走 `buildDiscountDigestMessage` 带链接。群里「没链接」先查当日幂等 JSON 的 `channel` 与 `.env.local`，不要误判为脚本未拼链接。
