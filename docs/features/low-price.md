# 最低价榜与 OneBot QQ 群日报

## 入口

- 排序逻辑：`src/lib/price-rank.ts` 的 `rankLowestPrices(rows, limit?)`；推送脚本先按完整候选集排序，再用 `pickDigestTarget()` 取第一条「已成功转链」的候选，不重写价格解析。
- cron：北京时间每天 19:00，由 `/etc/cron.d/xianbaoju-low-price-digest`（`CRON_TZ=Asia/Shanghai`）调 `deploy/low-price-digest-cron.sh`，在 web 容器内执行 `deploy/low-price-digest/send-low-price-digest.mjs`。
- 通道：用户自建 OneBot v11 HTTP 机器人（NapCat / go-cqhttp），POST `/send_group_msg`，`auto_escape=true`；默认 `ONEBOT_API_BASE=http://host.docker.internal:5700`，群号由 `ONEBOT_GROUP_ID` 指定（线报局 QQ 群 `1070858812`），`ONEBOT_TOKEN` 可为空。
- 幂等键：`low_price_digest:sent:<source>:<Asia/Shanghai 的 YYYY-MM-DD>`，写在 `channels_meta`；source 为 `cron`（19:00 定时）或 `manual`（部署验收/排障），两源互不影响；只有 OneBot 明确成功才写。
- 日志：`/var/log/xianbaoju-low-price-digest.log`，前缀 `[low-price-digest]`；任何情况下都不打印 `ONEBOT_TOKEN`。

## 命令

```bash
# 本地静态检查
bash -n deploy/low-price-digest-cron.sh deploy/setup-server.sh
node --check deploy/low-price-digest/send-low-price-digest.mjs
npm run typecheck
npm run lint

# 容器内 dry-run：只看候选与待发文本，不发送、不写幂等标记
cd /srv/xianbaoju
ACTIVE=$(cut -d'|' -f1 /var/lib/xianbaoju/bluegreen.active)
docker exec -w /app -e DB_PATH=/app/data/zhxb.db -e SITE_URL=https://xianbaoju.com "$ACTIVE" \
  node --experimental-strip-types low-price-digest/send-low-price-digest.mjs --dry-run

# 真实发送并覆盖 manual 幂等标记（仅配置完成后手动验收或排障用）
# 必须显式 --source=manual，否则会占用 cron 的当日名额。
docker exec -w /app -e DB_PATH=/app/data/zhxb.db -e SITE_URL=https://xianbaoju.com "$ACTIVE" \
  node --experimental-strip-types low-price-digest/send-low-price-digest.mjs --source=manual --force

# 宿主侧脚本同样支持 DRY_RUN=1 / FORCE=1，默认 source=cron；
# 手动验收要加 DIGEST_SOURCE=manual，不能只靠 FORCE=1。
DRY_RUN=1 /srv/xianbaoju/deploy/low-price-digest-cron.sh
DIGEST_SOURCE=manual FORCE=1 /srv/xianbaoju/deploy/low-price-digest-cron.sh

# 机器人侧：HTTP API 必须监听 0.0.0.0:5700（或只在 docker 网关地址上做反代），
# 容器内走 host.docker.internal；只监听 127.0.0.1:5700 时容器访问不到。
# 若监听 0.0.0.0，务必启用 access token 并用防火墙限制来源为宿主/docker 网关。
curl -sS http://127.0.0.1:5700/get_status
# 开启鉴权时：curl -sS -H "Authorization: Bearer <access_token>" http://127.0.0.1:5700/get_status

# 容器内可达性（先取 ACTIVE）：容器内没有 curl，用 Node 做 TCP 探针
ACTIVE=$(cut -d'|' -f1 /var/lib/xianbaoju/bluegreen.active)
sudo docker exec -i "$ACTIVE" node - <<'EOF'
const net = require('net');
const s = net.connect(5700, 'host.docker.internal');
s.setTimeout(3000);
s.on('connect', () => { console.log('ONEBOT_5700_OPEN'); s.end(); });
s.on('timeout', () => { console.log('ONEBOT_5700_TIMEOUT'); s.destroy(); });
s.on('error', (e) => { console.log('ONEBOT_5700_ERROR=' + e.code); });
EOF
# 探针只证明 TCP 可达；status/retcode/message_id 仍由下面的 --force 真发验收。

sudo tail -n 50 /var/log/xianbaoju-low-price-digest.log
```

容器内默认真实发送（cron 依赖此行为），只有显式 `--dry-run` 才空跑；默认 source=cron（`DIGEST_SOURCE` 或 `--source=` 可覆盖），`--force` 只忽略当前 source 的当日幂等。缺配置真实发送返回退出码 2，dry-run 无凭证仍可验证选品与文案。

## 不变量（改动前必读）

1. **正文优先取帖子 content，内容链接一律文字标签（2026-12-31 二次授权改版）**：消息正文取线报原文 `content`（`\r\n`/`\r` 归一为 `\n`、删除除 `\n` 外的控制字符；按码点超 1000 则整体回落，不做截断），但正文里**所有 http(s) 链接一律替换成文字标签 `前往${平台}${动作}`，不再显示任何 URL**；链接所在行替换后整行为空则删除该行，连续 ≥2 空行折叠为 1 行。末尾仅保留唯一 URL 行 `原文链接 ${site}/p/{postId}`——转化入口收口到原文链接 → 详情页直达按钮，群消息里不再出现任何转链/长链。
   - **平台映射**（按 URL host，大小写不敏感）：`jd.com`/`*.jd.com`（含 `u.jd.com`、`union-click.jd.com`、`prodev.m.jd.com`、`item.m.jd.com`）、`3.cn`、`jd.hk`/`*.jd.hk` → `京东`；`taobao.com`/`*.taobao.com`（含 `s.click`、`uland`）、`tmall.com`/`*.tmall.com`、`tb.cn`/`*.tb.cn` → `淘宝`；`pinduoduo.com`/`*.pinduoduo.com`、`yangkeduo.com`/`*.yangkeduo.com` → `拼多多`；`shop.sc.weibo.com` → `京东`（用户 2026-12-31 示例明确指定：微博商城内的该活动商品按京东处理）；其他 host 无平台词，标签为 `前往${动作}`。
   - **动作映射**（上下文 = 该 URL 最近的上一个非空且非纯 URL 行 + 其所在行去掉 URL 后的文字部分，大小写不敏感、按优先级）：含 `凑` → `凑单`；含 `拍`/`下单`/`购买`/`买`/`购` → `下单`；含 `券`/`卷`/`领`/`红包`/`🧧`/`薅`/`签到` → `领券`（`卷` 是线报里「券」的常见错别字，按「券」处理）；否则 → `打开`。
   - **fail-closed**：处理完成后若除「原文链接」行外仍残留 `http(s)://`（如 `new URL` 解析失败被原样保留的 URL），整条返回 "" 交调用方回落两段式，绝不发「半标签半裸长链」的混合消息。URL 解析失败不作跳过降级，直接 fail-closed。
   - content 为空或超 1000 码点时回落旧两段式 `线报局今日最低价：${标题}\n${site}/go/${linkId}`（同样带原文链接行），fallback 不变。`linkId` 必须是该帖 `provider` 非空且未失效的 `post_links.id`——**可结算判据不变（候选必须带 provider 推广链），只是链接不再出现在群消息里**。站点必须 `http(s)://` 开头且无空白/控制字符，链接原样拼接，不做 URL 编码；正文与标题清洗后均为空或站点/推广链 id 不合法则跳过。
2. **必须 `auto_escape=true`**：标题里的 CQ 码按纯文本发送，防止群消息注入。`src/lib/qq-notify.ts` 的 Qmsg 函数仍保留并优先用于 17:00，但已实现缺配置/失败回退 OneBot；不得删除 Qmsg，也不要再写「仅 Qmsg」或把回退路径改回单通道。
3. **候选口径固定**：近 24h、`status='published'`、未高置信过期、`invalid_score < INVALID_HIDE_SCORE`、`price > 0`、`price_flag <> 'suspect'`，并 `JOIN channels` 排除孤儿帖；页面与 cron 共用 `lowPriceCandidatePredicate()`，**候选集不设 SQL LIMIT**。日报在完整候选集排序后再追加「必须有 `provider <> ''` 且 `is_broken = 0` 的推广链」这一条，`pickDigestTarget()` 取到手价最低且可结算的第一名；一条都没有则当天跳过，绝不退回详情页链接。
4. **成功判定严格**：HTTP 200 且 JSON `status === "ok"` 且 `retcode === 0` 且 `data.message_id` 为正整数；401/403 等非 200 直接失败。10 秒超时，错误文案只给固定脱敏串，绝不含 token 或完整 URL。
5. **配置校验**：群号沿用 Qmsg 正则 `^[1-9]\d{4,11}$`；`ONEBOT_API_BASE` 默认 `http://host.docker.internal:5700`，明文 http 只允许 `localhost` / `127.0.0.1` / `::1` / `host.docker.internal`，其他域名必须 https；禁止 userinfo / query / hash，并去掉尾斜杠。`ONEBOT_TOKEN` 可为空。
6. **每个 source 当日只发一次**：北京时间日界与 cron 的 `CRON_TZ` 同口径；cron 与 manual 的幂等键完全隔离，已有同 source 标记且非 `--force` 必跳过，只有发送成功才写 `channels_meta`，值为 `{messageId,title,postId,linkId,finalPrice,stamp}`。
7. **锁独立**：`flock /var/lock/xianbaoju-low-price-digest.lock`，不与 17:00 的 `xianbaoju-discount-digest.lock` 共用；拿不到锁退出 0。

## 已知坑

- Qmsg 3.0 禁 URL，已不再用于本任务；17:00 最划算日报仍优先使用保留的 Qmsg 函数，但 2026-12-10 已实现 Qmsg 缺配置/失败回退 OneBot，不要删除 Qmsg，也不要再写「仅 Qmsg」。最低价日报依赖用户自建 OneBot，机器人必须先入群 `1070858812` 并启用 HTTP API。
- `host.docker.internal:5700` 是容器侧地址，需要 compose 的 `extra_hosts: ["host.docker.internal:host-gateway"]`（由部署编排负责）；机器人只监听 `127.0.0.1:5700` 时容器访问不到，必须监听 `0.0.0.0:5700` / docker 网关地址或在宿主做反代，并启用 token + 防火墙限制来源。若机器人跑在别的机器，必须走 https 域名，不能写明文 http 公网地址。
- `.env.example` 在本次 writeAllow 之外，不能写；`ONEBOT_API_BASE` / `ONEBOT_TOKEN` / `ONEBOT_GROUP_ID` 只写进生产 `/srv/xianbaoju/.env.local`。`ONEBOT_TOKEN` 不通过 `docker exec -e` 传，避免出现在 `ps` 参数里。
- `/etc/cron.d/xianbaoju-low-price-digest` 由 `deploy/setup-server.sh` 生成；手工改过会被下次重跑 setup-server.sh 覆盖，要改脚本本体或 setup-server.sh 的 cron 块。日志 touch/chmod 也在 setup-server.sh 里。
- 镜像必须复制 `deploy/low-price-digest/` 与 `src/lib/`（含 `price-rank.ts`）；`deploy/low-price-digest-cron.sh` 由宿主 cron 直接执行，不需要进镜像。脚本用 `node --experimental-strip-types` 动态 import 带 `.ts` 后缀的纯函数，本地静态检查不覆盖容器内路径，必须在容器内跑一次 `--dry-run` 才算验收。
- `--force` 会真实发送并覆盖当前 source 的当日幂等标记；手动验收必须 `--source=manual`，否则会吞掉 19:00 cron 的名额。排障时确认群消息条数，不要连续执行。未配置时退出码 2 是故意的，不能改成静默成功。
- 日报只送可结算推广链：`provider` 为空的原链即使能打开也不发（群里点开佣金归上游或根本没有佣金）。生产 2026-12-11 只读实测近 24h 候选 11,555 条、其中 3,468 条带京东推广链（0 条 is_broken=1），过滤后候选充足；若某天过滤后为 0，日报跳过并写日志，不要为「每天都有消息」改回 `/p/`。
- **改 `deploy/low-price-digest/*.mjs` 不会随 CD 上线**：CD 归档包按安全策略排除顶层 `deploy/`，`src/lib` 却会随包更新。2026-12-11 实测漏手工安装时出现「新 `qq-notify.ts` + 旧脚本」：旧脚本把帖子 id 当推广链 id 传入，生成 `/go/<postId>` 错链。正确流程是 scp/install 到 `/srv/xianbaoju/deploy/low-price-digest/` 并备份旧文件，再 `docker compose --env-file .env.local up -d --build` 重建；验收以容器内 `--dry-run` 输出含 `推广链=<linkId>`、`正文模式=content|fallback`，且消息为正文模式（内容链接全部文字标签化、除末尾 `原文链接 /p/<postId>` 外无任何 URL）或 fallback 模式（两段式）并带 `原文链接 /p/<postId>` 附录行为准。
- `SITE_URL` 若带 query/hash/空白会生成空消息并跳过，不会发出坏链接；日志不打印完整 URL，只说「SITE_URL 不合法」。
- `src/lib/price-rank.ts` 是已落地的共用纯函数（`rankLowestPrices(rows, limit?)` 与 `lowPriceCandidatePredicate(alias?)`）；容器内若报找不到模块/导出，优先查 Dockerfile 是否漏拷 `src/lib/`，不要再按「依赖未就位」放过。
- 2026-12-09 故障：NapCat 容器在、端口映射与 DNAT 规则也在，但容器内没有 `3000` 监听（只有 WebUI `6099`），web 容器探针 `host.docker.internal:5700` 返回 `ECONNREFUSED`，日报日志只显示 `发送失败：发送异常`。这是 QQ 登录态失效/OneBot HTTP 服务未启动，不是群号或鉴权错误；先扫码恢复，不要只重启 web 容器。详见 `docs/BUG经验录.md` 第九十五章。
