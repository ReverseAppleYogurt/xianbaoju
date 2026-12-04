# 线报局全自动 CD 运行手册（`.github/workflows/cd.yml`）

> 本文件是运行说明与审批留痕，不改变任何判定逻辑。CD 工作流属 `AGENTS.md:121` 的「外循环资产」，按 `AGENTS.md:132` 在此单列「请求修改外循环资产 + 理由 + 影响面」。

## 1. 审批留痕

| 项 | 内容 |
| --- | --- |
| 日期 | 2026-12-04 |
| 批准人 | 用户（人类） |
| 批准原文 | 「同意你全自动流程多agent加速完成」 |
| 资产 | 新增 `.github/workflows/cd.yml`（外循环资产） |
| 理由 | 把 CI 双绿后的部署从人工 scp / `--now` 闭环为全自动，且锚定同一 SHA；减少人工盯守与重复打包 |
| 影响面 | 仅新增一个 workflow：CI 工作流在 master push 成功时以 `workflow_run` 触发，另有 `workflow_dispatch`；工作流校验 CI+Docker 同 SHA 双绿后自动打包、scp 到服务器队列、触发 `scheduled-deploy.sh --now` 并验收，生产会被自动更新；纯文档/空提交跳过。失败走既有 `rollback()`，但切流属外部可见动作。不改 `ci.yml`/`docker.yml`/`scripts/verify.mjs`/`scripts/check-constraints.mjs` 判定链/`tests`/`package.json`；后续按人类「其余按推荐执行」批准，另新增 `scripts/check-cd.mjs`（静态门禁）与 `scripts/check-prod-config.mjs` 的 `/root.txt` 断言（见 #47），只增检查不放宽既有断言；不碰并发会话的 content-guard 改动 |
| 未覆盖的批准 | 本次批准**只**覆盖新增 `cd.yml` 及其凭据注入；不等同于批准改 `constraints.json` 的 `rules` 数组、`tests/**` 既有断言、`ci.yml` / `docker.yml` 的判定逻辑、`scripts/verify.mjs` / `scripts/check-constraints.mjs` 的判定逻辑。这些仍按 `AGENTS.md:126` 逐次人类批准 |

**请求修改外循环资产 + 理由 + 影响面（按 `AGENTS.md:132` 单列）**

| 资产 | 理由 | 影响面 |
| --- | --- | --- |
| 新增 `.github/workflows/cd.yml` | 自动化上述已人工执行的部署链；触发条件绑定 CI+Docker 双绿与同一 SHA，不自行判定放行 | master push 后自动上线生产；需要 4 个 GitHub Secrets；可被 `workflow_dispatch` 指定 SHA 手动重放；不改 CI/Docker 判定 |

**禁止越界（明确不做）**：不改 `rules` 数组、不放宽/删除 `tests/**` 既有断言、不改 `ci.yml` / `docker.yml` 判定、不改 `verify.mjs` / `check-constraints.mjs` 判定、不 commit/push 凭据、不把私钥写入仓库或聊天。

## 2. 完整流程图（文字版）

```
master push → CI 工作流 success → workflow_run 触发 CD（仅 workflow [CI]、master、push、completed/success）
  或 workflow_dispatch 手动指定 40 位 sha
  ↓
锁定目标 SHA：必须是 40 位小写十六进制；不取「此刻 HEAD」（BUG经验录 32.3）
  ↓ checkout 固定到该 SHA（fetch-depth: 0，persist-credentials: false）
双绿门禁：用 GITHUB_TOKEN 经 Actions API 查 ci.yml + docker.yml 同 SHA 的 run
  ├─ 任一 failed / api-error → 立即停，不部署
  ├─ 有 running/queued → 有界等待（35 分钟，覆盖 docker.yml 的 30 分钟构建上限），不无限挂起
  └─ 两者 success → 写 cd-manifest.txt：commit=<sha>、gate=ci.yml+docker.yml success head_sha=<sha>、
                    各 workflow 的 conclusion/run_id/url
  ↓
纯文档 / 空提交判定：git diff <parent> <sha>，改动全在 docs/ 或根 *.md → SKIP；无改动也 SKIP
  ├─ SKIP → 只打印 notice，不打包、不 scp、不触发部署
  └─ 部署 ↓
打包：git archive HEAD（根级条目、无 --prefix，见 #44），排除 .env* / data/ / artifacts/ / .git / .deploy-backup/
      服务端同口径复检禁用路径；写 .manifest 侧车（上述证据 + generatedAt/trigger/package/sha256）
  ↓
scp xianbaoju-<sha>.tar.gz + .manifest 到 /tmp/xbj-deploy/queue/
  ↓
ssh 触发 sudo -n bash /srv/xianbaoju/deploy/scheduled-deploy.sh --now /tmp/xbj-deploy/queue/<包>
      （脚本自带 flock；build→standby 健康检查→原子切 upstream→nginx reload→前门 200 + CSP 头
        →提交 active 指针→排空旧容器；磁盘 < MIN_FREE_GB 先保守 prune；失败自动 rollback）
  ↓
消费校验（防 flock SKIP 假绿）：queue 已无该包、done 已有该包、/var/lib/xianbaoju/scheduled-deploy.last
      有 'sha=<sha> ok=1' 行
  ↓
active 端口探活：读 /var/lib/xianbaoju/bluegreen.active 取端口（不写死 3000，INDEX.md:195-198），
      curl http://localhost:$port/api/health == 200，12 次 × 2s 重试
  ↓
sudo -n bash deploy/verify-deployment.sh（在服务器 /srv/xianbaoju 下执行）
  ↓
成功：DEPLOY_OK sha/window/active=ciying-web(-g):3000|3001 + 包归档 /tmp/xbj-deploy/done + 本步绿
失败：scheduled-deploy.sh 的 fail() → rollback() 自动执行；
      人工按第 5 节复核 active 指针与 ciying-xianbao:rollback tag，必要时手工完成整包回滚
  ↓
全自动归档（无需人工 scp）：工作流从服务器回传 /var/log/xianbaoju-scheduled-deploy.log、
      /var/lib/xianbaoju/scheduled-deploy.last、done 目录的 xianbaoju-<sha>.manifest
      与 verify-deployment.sh 的 RESULT: PASS 输出到 runner 的 artifacts/cd-<sha>/，
      再由 actions/upload-artifact 以 cd-<sha> 为名上传；失败也回传，但 job 仍 fail
```

注：CD 自身的 active 探针只断言 HTTP 200（不解析 body 的 `"ok":true`）；前门 200 + CSP 头由 `scheduled-deploy.sh:196-206` 在切流前断言，`verify-deployment.sh` 再做整体验收。单次探针异常先复测再回滚（BUG经验录 20.4）。

## 3. 需要用户提供的 GitHub Secrets

位置：GitHub repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**。

| Secret | 值 | 说明 |
| --- | --- | --- |
| `DEPLOY_HOST` | `43.143.21.3` | 生产机公网 IP |
| `DEPLOY_USER` | `ubuntu` | 登录用户；root 直登被拒，已关闭口令登录 |
| `DEPLOY_SSH_KEY` | **无口令** SSH 私钥（PEM/OpenSSH 全文） | 工作流以 `BatchMode=yes`、无 ssh-agent 连接，密钥必须无 passphrase；**推荐**新建专用密钥对（`ssh-keygen -t ed25519 -C "github-cd-xianbaoju"`），公钥装到生产机 `~ubuntu/.ssh/authorized_keys`，私钥只贴进 GitHub Secret；用户可自行决定复用现有密钥，但会扩大该密钥用途面。工作流写入 `$RUNNER_TEMP/xbj-deploy-key`（0600）并在退出时清理，绝不回显。**不要把私钥贴进聊天或仓库**，也不要提交到 `artifacts/` |
| `DEPLOY_KNOWN_HOSTS`（可选） | `ssh-keyscan -H 43.143.21.3` 的输出 | 配置后工作流用 `UserKnownHostsFile` + `StrictHostKeyChecking=yes`，未配置则用 `StrictHostKeyChecking=accept-new`；推荐配置以固定 host key、防中间人 |

`GITHUB_TOKEN` 由 `github.token` 自动注入，**不需要用户填写**；workflow 权限仅 `actions: read` + `contents: read`，只用 `gh api` 查同 SHA 的 CI/Docker run 状态与 run_id/url。不要为 CD 另建带写权限的 PAT。

## 4. 服务器前置条件（上线前逐项确认）

- `/srv/xianbaoju/deploy/scheduled-deploy.sh` 存在且可执行（`chmod +x`），依赖 `flock` / `tar` / `curl` / `docker` / `nginx -s reload` 可用；日志 `/var/log/xianbaoju-scheduled-deploy.log`（0600）。
- 队列 `/tmp/xbj-deploy/queue`、归档 `/tmp/xbj-deploy/done`、状态目录 `/var/lib/xianbaoju`（含 `bluegreen.active`、`scheduled-deploy.lock`、`scheduled-deploy.last`、代码备份与镜像 ID 记录）存在；消费校验依赖 `scheduled-deploy.last` 写入 `sha=<sha> ok=1`。
- `ubuntu` 可**免密 sudo 且支持 `sudo -n`**（工作流以非交互方式执行 `scheduled-deploy.sh` 与 `verify-deployment.sh`）；SSH 仅公钥登录、私钥无口令。
- `/srv/xianbaoju/deploy/verify-deployment.sh` 存在且可执行；`cd.yml` 已显式传 `DOMAIN=xianbaoju.com`（否则 `verify-deployment.sh:89-95` 会跳过 80→301、HSTS、HTTPS 200 三项检查），`APP_DIR` 用脚本默认 `/srv/xianbaoju`。
- 磁盘护栏：脚本 `MIN_FREE_GB` 默认 12（#46 已落地），按 `df -BM` 折算；不足时先 `docker builder prune -af` + `docker image prune -f`（不带 `-a`，不碰 tagged/rollback 镜像），复测仍不足即 FAIL。**2026-12-04 现场实测**：`df -h /srv/xianbaoju` → `/dev/vda2 40G 29G 8.9G 77% /`，**低于 12G 门槛**，CD 首次部署会命中 DISK_PREFLY 并触发保守 prune；启用前需先扩充可用空间或确认 prune 后 ≥12G。
- nginx 已迁移到 `proxy_pass http://xbj_backend`（scheduled-deploy 前提）；蓝绿两个独立服务，避免 Recreate。

**已知前置缺口（需人决定先补哪些）**

| 编号 | 缺口 | 对 CD 的影响 | 状态 |
| --- | --- | --- | --- |
| #47 | 第三方验证文件靠手工 nginx location；模板 `deploy/nginx.conf` 无 `/root.txt`，重跑 `setup-server.sh` 会漂移 | CD 本身不改 nginx，但模板重跑会让验证文件公网 404；建议先补模板 + 断言，否则「上线成功」不等于验证可用 | 模板已补 `/root.txt` 三个 server 块 + `check-prod-config` 断言，待现场复核（详见 `docs/ci-suggestions.md` #47） |
| #44 | 带 `--prefix` 的部署包 + 陈旧 `xianbaoju-*` 目录污染构建上下文 | CD 打包必须输出**根级条目**且失败后清理新目录；否则 build 会因双份源码失败 | 待落地（CD 打包侧必须自行规避） |
| #45 | backup-drill 按文件名倒序误选旧备份 | 回滚演练证据可能假红；CD 回滚后验收不要依赖文件名顺序选备份 | 2026-12-02 已关闭（mtime 排序 + 正则过滤 + 负测），回滚演练仍需现场确认 |

建议顺序：先 #44（决定 CD 包能否解包成功）→ 再 #47（防止模板重跑让公网验证回归）→ #45 已关闭仅复核。具体优先级由人拍板。

## 5. 手动触发与回滚步骤

**手动触发**：GitHub Actions 页选 `CD` workflow → **Run workflow** → 填 `sha`，必须是 **40 位小写十六进制**（短 SHA / 空值会被「锁定目标 SHA」步骤拒绝）。工作流不取「此刻 HEAD」；自动触发则锚定 `workflow_run.head_sha`。双绿门禁仍会查该 SHA 的 ci.yml + docker.yml 均 success 后才部署，不得绕过。全局 `concurrency.group=cd-xianbaoju-deploy`、`cancel-in-progress: false`：部署中途取消会留下半切流状态，因此排队而不是 cancel；已有同 SHA 包在队列时先查 `/tmp/xbj-deploy/queue/` 与 `scheduled-deploy` 进程，避免重复打包（BUG经验录 17.14）。

**自动失败**：`scheduled-deploy.sh` 的 `fail()` 已调用 `rollback()`：先把 upstream 切回 `ACTIVE_PORT` 并 `nginx -t && nginx -s reload` → 停并删 standby → 从代码备份恢复 + `chmod +x deploy/*.sh` → **写回 `bluegreen.active` 旧值** → 用 `ciying-xianbao:rollback`（缺失才退回 `scheduled-deploy.previous-image` 记录的镜像 ID）恢复 `latest` → 清维护标记 → 记 `ROLLBACK done`。

**人工复核/整包回滚（按 `docs/BUG经验录.md` 22.4）**：

1. 先核对三件：`cat /var/lib/xianbaoju/bluegreen.active` 是否为旧值、`docker inspect` 的 `latest` 是否等于 `:rollback`、前门 200 且 CSP 头存在；`TAG_RESTORED=YES` 才算回滚成功。
2. **不要只 `cp` 回代码再 `up -d --build`**：compose 三个服务共用 `latest` 且 build 后旧镜像可能已被 prune，`docker tag <old-id>` 会静默失败；必须同时恢复 `ciying-xianbao:rollback` 与 `bluegreen.active` 指针，否则下次部署/self-heal 仍指向失败版本。
3. 需要恢复数据库时按 `docs/INCIDENT-RESPONSE.md` 的顺序：停 web/backup → 清 `zhxb.db-wal` / `-shm`（**不能先删 `.db` 本体**）→ 覆盖备份库 → `chmod +x deploy/*.sh` → `up -d --build` → `bash deploy/verify-deployment.sh`。
4. 中止/回滚后同时处理「进程、维护标记、锁、队列包」四件事；演练包必须从队列移除，避免 05:00 cron 误重试。
5. 单次探针失败先复测再决定是否回滚（BUG经验录 20.4 的误回滚教训）。

## 6. 验收证据

**证据分三处：CD 全自动归档上传的 Actions artifact（`artifacts/cd-<sha>/`）、CI 上传的 Actions artifact、CD workflow 日志与生产机现场文件。** CD 成功后由工作流把服务器证据回传到 runner 的 `artifacts/cd-<sha>/` 并用 `actions/upload-artifact` 上传；失败也回传，但 job 仍 fail。不再需要人工 `scp` 回证据。

1. **CI 证据（artifact）**：在 CD manifest 给出的 CI run（run_id/url）里下载 `verify-evidence` artifact，解压后的 `artifacts/*.json`（如 `verify-ci-<sha>.json`）必须满足 `mode=full`、`ok=true`、`failed=0`、`skipped=0`、步骤齐全、`gitCommit == <sha>`。CI 用 `scripts/check-evidence.mjs` 做机器校验；只上传 `*.json`，完整日志留在 runner。Docker 证据：manifest 里 docker.yml 的 run_id/url，`head_sha` 与 CI 同一 SHA 且 conclusion=success。
2. **CD 证据（Actions 日志）**：双绿门禁 `gate sha=<sha> ci.yml=success docker.yml=success`；`cd-manifest.txt` 的 `commit` / `gate` / 两个 run_id/url / `package` / `sha256` / `generatedAt` / `trigger`；消费校验通过；`active=... port=...` 与 `health=200`；`verify-deployment.sh` 的 `RESULT: PASS`（`check` 项全绿、`todo` 项如实列出）。
3. **生产机现场证据**：`/var/log/xianbaoju-scheduled-deploy.log` 中 `DEPLOY_START sha=...` → `DISK_PREFLY` → `EVIDENCE ...` → `DEPLOY_OK sha=<sha> window=<s>s active=ciying-web(-g):3000|3001`；`/var/lib/xianbaoju/scheduled-deploy.last` 的 `... sha=<sha> ok=1 window=...s active=...`；`/tmp/xbj-deploy/queue/` 无该包、`/tmp/xbj-deploy/done/` 有该包与同名 `.manifest`。失败时日志必须有 `FAIL ...` + `ROLLBACK begin/done`，并留 active 指针与 tag 复核记录。
4. **CD 全自动归档（Actions artifact）**：`artifacts/cd-<sha>/` 由工作流从服务器回传后通过 `actions/upload-artifact` 以 `cd-<sha>` 为名上传（14 天保留，`if-no-files-found: error`），包含 `server/scheduled-deploy.log`（源 `/var/log/xianbaoju-scheduled-deploy.log`）、`server/scheduled-deploy.last`（源 `/var/lib/xianbaoju/scheduled-deploy.last`）、`server/xianbaoju-<sha>.manifest`（源 done 目录）、`verify-deployment-<sha>.log`（含 `RESULT: PASS` 与 `PASS sha=<sha>` 行）、`runner-cd-manifest.txt`、`cd-meta.txt`、`evidence-index.txt`。失败时归档步骤以 `always()` 同样回传日志与状态供排障，但 job 仍 fail。

**核对方法**：把 CI 证据 `gitCommit`、CD manifest `commit`、包 `.manifest` 的 `commit`、`scheduled-deploy.last` 的 `sha`、`DEPLOY_OK sha` **五处对齐到同一 commit**；任一为 `null`、指向父提交，或 `ok=false` / `failed>0` / `mode=only`，都**不得**宣布 CD 成功。归档证据以 `artifacts/cd-<sha>/` 为准：核对 `scheduled-deploy.last` 的 `sha=<sha> ok=1`、done 目录 `.manifest` 的 `commit` 与 `DEPLOY_OK sha` 一致，以及 `verify-deployment.sh` 的 `RESULT: PASS` 输出无失败项；不再需要人工 `scp`。证据缺口如实写进交付物，不用口头结论替代。
