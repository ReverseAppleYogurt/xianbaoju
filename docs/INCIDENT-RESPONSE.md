# 应急预案（崩溃自愈 / 篡改检测 / 密钥 / 数据）

> 适用：生产 `43.143.21.3`，`/srv/xianbaoju`，nginx 反代 + docker compose。
> **约束：ICP 备案已通过、HTTPS 已启用**（闽ICP备2026049182号-1，2026-12-04 用户提供）：公网域名入口实测可达（80→301、443 200，证书含 www，HSTS/CSP 生效），内部 127.0.0.1/localhost 80 探针例外保留；www/DNSPod 与证书续期继续观察。联盟投放仍需官方资质/授权确认，当前不接联盟投放。
> 原则：**自动只做「进程崩溃恢复」，其他一律只报告、由人执行**。破坏性动作默认 dry-run（`docs/BUG经验录.md` 17.12）。

## 0. 能力边界（先看，避免误判）

| 场景 | 自动动作 | 人动作 |
|---|---|---|
| A 进程 / 健康崩溃 | `deploy/self-heal.sh` 可自动 `docker compose restart web` | 冷却耗尽、重启后仍红时介入 |
| B 页面 / 源码篡改、nginx 劫持、DNS 劫持 | **只检测并报告**（`integrity-baseline.sh check`） | 确认差异 → 可信包重部署 → 必要时轮换密钥 → 重打基线 |
| C 密钥泄露 / 后台被撞库 | 无（只有告警） | 轮换密钥、吊销会话、改 IP 闸门 |
| D 数据损坏 / 误删 | 无（只有 `backup-drill` 演练） | 停服 → 清 WAL/SHM → 恢复备份 → 验收 |

**重启不能修复**：配置漂移（`restart` 不重读 `.env.local`、不重建容器）、镜像内文件被改、nginx 运行配置被改、DNS/备案拦截页接管。这些必须走「可信包重部署」。

## 1. 场景 A：网站崩溃，程序自动恢复

**判据（自建探测，不复用 `health-cron.sh` 的混合计数）**
1. `http://127.0.0.1/` 返回 200 且响应头有 `content-security-policy`；
2. `http://127.0.0.1:3000/api/health` 返回 `"ok":true`；
3. `docker inspect ciying-web` 健康态为 `healthy`。

任一不满足即计一次失败（首页还要求响应 < 6 秒，覆盖「health 200 但页面卡死」），连续 2 次才动作。

**分级动作（2026-11-14 升级）**

| 级别 | 动作 | 触发条件 | 冷却 | 默认 |
|---|---|---|---|---|
| L1 | `docker compose restart web` | 连续 2 次探测失败 | 30 分钟最多 2 次 | 启用 |
| L2 | `docker compose up -d`（重读 env、重建容器）；CSP 缺失时 `systemctl restart nginx` | L1 已试且仍失败 | 60 分钟最多 1 次 | 启用 |
| L3 | `sync && systemctl reboot`（重启整台服务器） | 连续失败 ≥3 次且 L1/L2 已试 | 6 小时最多 1 次 | **已启用**（`ALLOW_REBOOT=1`，2026-11-14） |

安全护栏：
- 独立计数 `/var/lib/xianbaoju/self-heal.fails` + `flock` 独占；各级冷却独立存 `self-heal.l1/l2/l3`；
- 时钟回拨会重置窗口，不会永久静默停摆；
- 采集 worker 持锁时**跳过动作**（避免掐断在途采集造成 `stalledSources` 自激），动作前二次检查；
- `--dry-run` 只打印计划，不写冷却 / reboot 状态；
- L3 前置：`sync` + `logger` + 写 `self-heal.reboot-pending`；重启后首轮探测恢复则记录 `REBOOT_RECOVERED`。

```bash
sudo /srv/xianbaoju/deploy/self-heal.sh --dry-run          # 审查（只打印）
sudo /srv/xianbaoju/deploy/self-heal.sh                    # L1/L2 生效
sudo ALLOW_REBOOT=1 /srv/xianbaoju/deploy/self-heal.sh     # 允许 L3 重启服务器
sudo tail -30 /var/log/xianbaoju-self-heal.log
```

**日志**：`/var/log/xianbaoju-self-heal.log`（0600）。`restart: unless-stopped` 已覆盖容器主进程退出；本脚本补的是「unhealthy / 前台 502 但容器还活着 / 页面卡死」；整机卡死（SSH 也不通）只能靠 L3。

## 2. 场景 B：被攻击 / 劫持，自行发现与恢复准备

**基线**：仅在**可信部署完成后**由人执行 `init`，生成 `/var/lib/xianbaoju/integrity.baseline`（root 600，位于 APP_DIR 之外）与 nginx 运行配置基线。基线缺失时 `check` 直接 **FAIL**，不假绿。

```bash
sudo /srv/xianbaoju/deploy/integrity-baseline.sh init    # 仅可信部署后
sudo /srv/xianbaoju/deploy/integrity-baseline.sh check   # 默认只读
sudo tail -40 /var/log/xianbaoju-integrity.log
```

`check` 覆盖 `src/`、`scripts/`、`deploy/`、`public/`、`next.config.ts`、`docker-compose.yml`、`Dockerfile`、`package*.json`，排除 `.next/`、`node_modules/`、`data/`、`artifacts/`、`backups/`、`.deploy-backup/`、`*.log`、生产 `.env.production`；并单独校验 nginx 运行配置与 SQLite `PRAGMA integrity_check`。输出 `MODIFIED_OR_MISSING` / `BASELINE_EXTRA_FILES` 时 **RESULT: FAIL**，但**不删不改任何文件**（防止误隔离日志、上传图或 `.next`）。

**需人动作**：① 先看差异是不是自己刚部署的（是则重跑 `init`）；② 若确认为 webshell / 注入脚本，从可信 `git archive` 包重部署（tar 是「覆盖不删」，必须人工定位并隔离基线外文件，且 `chmod +x deploy/*.sh`）；③ nginx 配置异常时从 `.deploy-backup/<ts>/` 恢复并 `nginx -t`；④ 域名被备案拦截页 / DNS 劫持只能在注册商与云控制台处理，AI 代做不了；⑤ 收尾重跑 `check` + `deploy/verify-deployment.sh`。

## 3. 场景 C：密钥泄露 / 后台被撞库

**判据**：后台异常登录日志、`/api/health` 带 token 的 `counts` 缺失、CSP 报告突增、出站流量异常。
**需人动作**（AI 不代做实值轮换）：`node deploy/generate-secrets.mjs --force` 轮换 `ADMIN_PASSWORD` / `ADMIN_SECRET` / `USER_SECRET` / `IMG_PROXY_SECRET`；提高 `ADMIN_SESSION_EPOCH` 吊销全部旧会话；核对 `ADMIN_ALLOWED_IPS`；改完 `up -d` 重启（改运行时变量不必 rebuild）。轮换前备份 `.env.local`，轮换后跑 `deploy/verify-deployment.sh`。

## 4. 场景 D：数据损坏 / 误删

**回滚点**：`/srv/xianbaoju/.deploy-backup/<ts>/`（`before.tar.gz` + `zhxb.db.bak` + `cron.d.bak`）、sidecar 每日 `/srv/xianbaoju/backups/`（保留 7 份）、`scripts/restore.mjs --force` 前的 `integrity_check`。

> **同机备份 ≠ 异地回滚点**：`data/` 与 `backups/` 都是同一块盘的 bind mount，主机失陷或磁盘损坏会一起没。`docker-compose.yml` 里「独立卷/分盘」的注释与实现不符，异地备份仍待办（`docs/INDEX.md` §7 #5）。

恢复顺序（人执行，需维护窗口）：停 web/backup → 清 `zhxb.db-wal` / `-shm`（不能先删 `.db` 本体）→ 覆盖备份库 → `chmod +x deploy/*.sh` → `up -d --build` → `bash deploy/verify-deployment.sh`。每月跑一次 `scripts/backup-drill.mjs` 并落 `artifacts/`。

## 5. DDoS / XSS 现状与应急

- 现有：nginx 分层 zone（`deploy/nginx-limits.conf`：page 30r/s、static 100r/s、img 20r/s、worker 6r/m、SSE 2r/s），应用层 `src/lib/ratelimit.ts` 滑动窗口 + 登录/发码/出图/评论多层限流，CSP nonce + strict-dynamic，`src/lib/allowlist.ts` + DNS 复查防 SSRF，`deploy/egress-guard.sh` 封元数据与 RFC1918。
- 边界：单实例进程内计数，重启清零、多副本各算各的；L3/L4 洪泛与伪造 IP 挡不住，**需 CDN/WAF**（ICP 前置已满足，但接入尚未执行、需单独批准，届时设 `TRUST_PROXY=cloudflare`）；HTTPS/HSTS 已于 2026-12-04 启用（443 正式证书、80→301，HSTS `max-age=63072000; includeSubDomains`），证书到期 2027-03-04 05:41:03 UTC，需观察续期。
- 应急：先在 nginx 临时下调对应 zone、确认 `nginx -t` 再 reload；被刷接口可在 `check-prod-config.mjs` 口径内加只读断言；不要临时关 CSP 或 TT 开关（生产已 `CSP_TRUSTED_TYPES=off` 且被硬校验）。

## 6. 启用清单（**需人确认 + 维护窗口**，本轮未在生产启用）

```bash
sudo chmod +x /srv/xianbaoju/deploy/self-heal.sh /srv/xianbaoju/deploy/integrity-baseline.sh
sudo test -x /srv/xianbaoju/deploy/self-heal.sh && echo EXEC_OK
# cron 片段（必须 LF，改前先备份 /etc/cron.d/xianbaoju）
# L1/L2 自愈（默认；会真的重启容器）
* * * * * root /srv/xianbaoju/deploy/self-heal.sh >> /var/log/xianbaoju-self-heal.log 2>&1
# 如需「整机卡死也自动重启服务器」，显式加 ALLOW_REBOOT=1（6 小时最多 1 次）：
# * * * * * root ALLOW_REBOOT=1 /srv/xianbaoju/deploy/self-heal.sh >> /var/log/xianbaoju-self-heal.log 2>&1
*/10 * * * * root /srv/xianbaoju/deploy/integrity-baseline.sh check >> /var/log/xianbaoju-integrity.log 2>&1
```

> `self-heal.sh` 默认执行 L1/L2；**L3 已于 2026-11-14 启用**（`setup-server.sh` 模板与线上 cron 均带 `ALLOW_REBOOT=1`，连续失败 ≥3 次 + 6 小时冷却）。若只想观察，把 cron 改成 `... --dry-run`。`init` 必须在可信部署后由人执行，否则 `check` 会 FAIL。

## 7. 证据与复核

- 护栏：`node scripts/check-emergency.mjs`、`node scripts/check-emergency.mjs --self-test`（负向用例必须被抓到）。
- 部署后：`bash deploy/verify-deployment.sh`、`curl -s http://127.0.0.1:3000/api/health`、公网首页 200；HTTPS 当前态四件套：`curl -s -o /dev/null -w '%{http_code} %{redirect_url}' http://xianbaoju.com/` 期望 301 到 https；`https://xianbaoju.com/`、`https://www.xianbaoju.com/` 均 200；`curl -sI https://xianbaoju.com/ | grep -i strict-transport-security` 期望 `max-age=63072000; includeSubDomains`，CSP 含 `upgrade-insecure-requests`；服务器本机 `http://127.0.0.1/` 与 `/api/health` 仍 200（内部探针例外）。
- 本轮证据落 `artifacts/`；`check-emergency.mjs` 由 `.github/workflows/emergency.yml` 作为独立门禁运行，但**未接入 `scripts/verify.mjs` 放行判定**（改判定逻辑需人逐次批准），见 `docs/ci-suggestions.md` #23。

## 8. 未覆盖 / 需人提供

1. 异地备份存储（对象存储或第二台机）与恢复演练窗口。
2. CDN / WAF（尚未接入，需单独批准；443 证书已于 2026-12-04 签发生效并实测，不再列为待办；www/DNSPod 状态继续观察）。
3. 外部拨测节点（DNS 劫持本机拨测看不出）。
4. 生产启用自愈 cron、`init` 基线的维护窗口与书面确认。
5. 三家电商官方活动同步的授权 API 与合规口径（联盟投放仍需官方资质/授权确认，当前不接联盟投放）。

## 9. 本轮已知缺口（如实披露，不宣称完成）

1. **后台 activities CRUD 不存在**：全仓唯一写入是 `src/lib/seed.ts` 的种子数据，`src/app/admin/**` 没有活动增删改；因此「方案 A（后台手工录入活动元数据 + 到期下架）」以此为**前置依赖**，本轮未实现（改 `src/` 需 rebuild 与产品决策）。
2. **`scripts/prune-activities.mjs` 是人工全量清理**：超过保留期（默认 90 天）的 `end_at` 行会被 DELETE；保留期属产品决策，需人拍板。默认 dry-run **不写库但会写导出 JSON 到 `artifacts/`**；`--apply` 前必须停 web（已打印告警），先在线备份再导出再删除。2026-11-20 起另有 `scripts/auto-prune-activities.mjs` 专供 cron 每日自动清理「已发布且超保留期」的行（见本节第 9 项）。**2026-11-23 起 `/huodong` 不再展示「已结束 / 存档」区，活动到期即时下线；物理删除仍按保留期由 cron 执行。**
3. **cron 模板曾会覆盖手工追加（已收敛）**：`deploy/setup-server.sh` 的 `/etc/cron.d/xianbaoju` 模板已含 self-heal / integrity；2026-11-20 又把 `/etc/cron.d/xianbaoju-activities` 纳入同一脚本安装。若再手工追加其它 cron 仍会被重跑覆盖，纳入模板属部署脚本变更，**需人批准**。
4. **`scripts/check-emergency.mjs` 未接放行判定**：`.github/workflows/emergency.yml` 已把它作为独立门禁运行（2026-11-20 现场核对），但它不在 `scripts/verify.mjs` 的 STEPS 里，结果不能替代 `verify --full` 与 Docker 双绿的放行证据；接入放行判定需人逐次批准（见 `docs/ci-suggestions.md` #23）。
5. **本机未跑 `npm run verify -- --full`**：dev 常驻 3000 与 `next build` 共用 `.next`（`no-dev-build-conflict`）；构建/冒烟/契约结论以干净 runner CI 为准。
6. **CSP 头丢失只告警不重启**：备案拦截页接管或 nginx 漂移都会让 CSP 检查失败，但重启修不了，故 `self-heal.sh` 只记录 `WARN`，避免耗尽冷却；真正的劫持处置走第 2 节人动作。
7. **certbot 会改写 nginx 基线**：签发/续期后 `integrity-baseline.sh check` 必然报 `NGINX_CONFIG_CHANGED`，需在每次可信变更后重跑 `init`；本轮已签发证书并改 nginx，后续每次续期都要重跑 `init` 并复核 `nginx -t`。
8. **本轮证据文件**：`artifacts/verify-20261114-003832.json`（quick 9/9）、`_task2_verify.txt`（护栏 30+/负向 5、format/lint/typecheck/262 单测、活动 dry-run）、`_task2_e2e.txt`（契约 + 全量 E2E）、`artifacts/activities-prune-*.json`（导出）。提交后以干净 runner 证据包为准。
9. **已发布过期活动自动清理（2026-11-20 落地，已纳入部署模板）**：
   - `scripts/auto-prune-activities.mjs`：只删 `is_active=1 AND end_at < now-保留期`（默认 90 天，可用 `--retention-days` 或 `.env.local` 的 `ACTIVITIES_PRUNE_RETENTION_DAYS` 调整）；**不写 `is_active`**。默认 dry-run，`--apply` 才写；WAL 在线备份（保留 7 天）+ 导出 JSON 到 `artifacts/`（保留 30 天）+ `busy_timeout=10000`，可在 web 运行时执行，无需停站。2026-11-23 起 `/huodong` 只查进行中活动，已结束的不展示（与自然过期的 30s 缓存延迟由查询层二次过滤兜住）。
   - `deploy/activities-prune-cron.sh` + `/etc/cron.d/xianbaoju-activities`：每日 03:20（`CRON_TZ=Asia/Shanghai`），独立 flock；从 `.env.local` 读 `DB_PATH`/`TZ_OFFSET`/开关/保留期，并把容器 `/app/data/*` 映射回宿主机挂载目录（沿用 stats-cron.sh 范式）。
   - 紧急停：在 `/srv/xianbaoju/.env.local` 加 `ACTIVITIES_PRUNE_ENABLED=0`，cron 每次读文件，**无需 rebuild**。
   - 护栏：`node scripts/check-emergency.mjs` 新增 15 项断言、`--self-test` 新增 4 个负向用例；该护栏由 `emergency.yml` 独立运行，但未接入 `verify.mjs` 放行判定（见本节第 4 项）。
   - 手动验证：`npm run activities:prune`（dry-run）/ `npm run activities:prune:apply`（写库，先确认备份与导出）。
