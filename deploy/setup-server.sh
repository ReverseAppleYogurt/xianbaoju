#!/usr/bin/env bash
# 线报局 · 服务器一键部署（Ubuntu 22.04 / 24.04）
#
# 全部组件免费：Docker CE、Nginx、Let's Encrypt、系统 cron、ntfy.sh 告警。
# 用法（先把整个项目目录上传到 /srv/xianbaoju，含 deploy/.env.production）：
#   sudo bash /srv/xianbaoju/deploy/setup-server.sh xianbaoju.com you@example.com
#
# 前置条件：域名 A 记录已指向本机、安全组放行 80/443、大陆节点已完成 ICP 备案。
set -euo pipefail

DOMAIN="${1:-}"
EMAIL="${2:-}"
APP_DIR="${APP_DIR:-/srv/xianbaoju}"

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 sudo 运行"; exit 1
fi
if ! [[ "$DOMAIN" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$ ]]; then
  echo "用法：sudo bash deploy/setup-server.sh <域名> <certbot 邮箱>"; exit 1
fi
if [[ "$EMAIL" != *@* ]]; then
  echo "第二个参数请填 certbot 通知邮箱"; exit 1
fi
if [ ! -f "$APP_DIR/package.json" ]; then
  echo "没找到 $APP_DIR/package.json：请先把项目上传到 $APP_DIR"; exit 1
fi
if [ ! -f "$APP_DIR/deploy/.env.production" ]; then
  echo "缺少生产配置 deploy/.env.production（含随机密钥，已被 .gitignore 排除，不会随 git clone 带过来）。"
  echo "请在本机已 npm install 的目录执行：node deploy/generate-secrets.mjs"
  echo "再把生成的 deploy/.env.production 上传到 $APP_DIR/deploy/ 后重跑本脚本。"
  exit 1
fi

echo "==> 1/7 安装免费组件（Docker / Nginx / certbot）"
if ! command -v docker >/dev/null 2>&1 ||
   ! command -v nginx >/dev/null 2>&1 ||
   ! command -v certbot >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    docker.io nginx certbot python3-certbot-nginx curl python3
fi
# Ubuntu 24.04 的 apt 里有 docker-compose-plugin，22.04 往往没有，
# 所以先单独试装；仍不可用时再拉官方独立二进制（架构自动判断）。
if ! docker compose version >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker-compose-plugin >/dev/null 2>&1 || true
fi
if ! docker compose version >/dev/null 2>&1; then
  # 供应链加固（2026-12-31 扫描 P2）：pin 版本并校验 SHA256，不用 releases/latest，
  # 避免上游被投毒时静默下载恶意二进制。哈希值取自官方 release 的 .sha256 文件。
  COMPOSE_VERSION="v2.40.3"
  case "$(uname -m)" in
    x86_64)
      COMPOSE_BIN="docker-compose-linux-x86_64"
      COMPOSE_SHA256="dba9d98e1ba5bfe11d88c99b9bd32fc4a0624a30fafe68eea34d61a3e42fd372"
      ;;
    aarch64|arm64)
      COMPOSE_BIN="docker-compose-linux-aarch64"
      COMPOSE_SHA256="d26373b19e89160546d15407516cc59f453030d9bc5b43ba7faf16f7b4980137"
      ;;
    *) COMPOSE_BIN="" ;;
  esac
  if [ -n "$COMPOSE_BIN" ]; then
    mkdir -p /usr/local/lib/docker/cli-plugins
    COMPOSE_TMP="$(mktemp /tmp/docker-compose.XXXXXX)"
    if curl -fsSL --max-time 60 \
      "https://github.com/docker/compose/releases/$COMPOSE_VERSION/download/$COMPOSE_BIN" \
      -o "$COMPOSE_TMP"; then
      # 校验通过才落盘；失败立即中止，不得吞掉校验结果
      echo "$COMPOSE_SHA256  $COMPOSE_TMP" | sha256sum -c - || {
        rm -f "$COMPOSE_TMP"
        echo "docker-compose $COMPOSE_VERSION SHA256 校验失败，拒绝安装"; exit 1
      }
      mv "$COMPOSE_TMP" /usr/local/lib/docker/cli-plugins/docker-compose
    else
      rm -f "$COMPOSE_TMP"
      echo "警告：docker-compose $COMPOSE_VERSION 下载失败（网络不通），跳过（稍后校验 docker compose 是否可用）"
    fi
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose 2>/dev/null || true
  fi
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "docker compose 插件不可用，请按官方文档装 Docker 官方源后重跑："
  echo "https://docs.docker.com/engine/install/ubuntu/"; exit 1
fi
systemctl enable --now docker >/dev/null
systemctl enable --now nginx >/dev/null

echo "==> 2/7 部署 .env.local（随机密钥 + 真实域名）"
if [ ! -f "$APP_DIR/.env.local" ]; then
  cp "$APP_DIR/deploy/.env.production" "$APP_DIR/.env.local"
  sed -i "s|^NEXT_PUBLIC_SITE_URL=.*|NEXT_PUBLIC_SITE_URL=https://$DOMAIN|" "$APP_DIR/.env.local"
  echo "已生成 .env.local"
else
  echo "沿用现有 .env.local（不覆盖，保护已填的 SMTP 等配置）"
fi
# 无条件收紧：手工 scp/cp 上来的 .env.local 常是 644，里面有 ADMIN_PASSWORD/WORKER_TOKEN/SMTP_PASS
chmod 600 "$APP_DIR/.env.local"

echo "==> 3/7 配置 Nginx 反代（已有证书装完整模板；新机先用 HTTP 引导）"
# limit_req_zone 只能定义在 http{}：conf.d/*.conf 会被 nginx.conf 的 http{} include，
# 必须先安装再生成站点配置，否则 nginx -t 会因未定义 zone 失败。
# 2026-12-06：完整模板引用正式证书与 xbj_backend；新机上两者都还不存在。
# 已有证书的机器必须继续装完整 HTTPS 模板，避免重跑时把线上降级成明文 HTTP。
install -m 644 "$APP_DIR/deploy/nginx-limits.conf" /etc/nginx/conf.d/xianbaoju-limits.conf
install -m 644 "$APP_DIR/deploy/xianbaoju-upstream.conf" /etc/nginx/conf.d/xianbaoju-upstream.conf
mkdir -p /var/www/certbot /etc/letsencrypt/renewal-hooks/deploy
if [ -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  echo "检测到已有正式证书，直接安装完整 HTTPS 模板"
  sed "s/__DOMAIN__/$DOMAIN/g" "$APP_DIR/deploy/nginx.conf" \
    > /etc/nginx/sites-available/xianbaoju
else
  echo "未检测到正式证书，先安装纯 HTTP 引导配置（ACME webroot）"
  cat > /etc/nginx/sites-available/xianbaoju <<'BOOTSTRAP'
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name 127.0.0.1 localhost;
    server_tokens off;
    client_max_body_size 2m;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
        default_type "text/plain";
        try_files $uri =404;
        access_log off;
    }

    location / {
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_pass http://xbj_backend;
    }
}

server {
    listen 80;
    listen [::]:80;
    server_name __DOMAIN__ www.__DOMAIN__;
    server_tokens off;
    client_max_body_size 2m;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
        default_type "text/plain";
        try_files $uri =404;
        access_log off;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}
BOOTSTRAP
  sed -i "s/__DOMAIN__/$DOMAIN/g" /etc/nginx/sites-available/xianbaoju
fi
ln -sf /etc/nginx/sites-available/xianbaoju /etc/nginx/sites-enabled/xianbaoju
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx

echo "==> 4/7 构建并启动容器（NEXT_PUBLIC_* 必须在 build 时注入）"
cd "$APP_DIR"
mkdir -p data backups
# backup sidecar 覆盖 entrypoint，不会自己 chown；宿主必须先修属主，否则 uid 999 写不进 ./backups
chown -R 999:999 data backups
chmod 700 data backups
# --env-file 用于 compose 的 ${...} 插值；服务级 env_file 读的是同一份 .env.local
docker compose --env-file .env.local up -d --build

echo "==> 5/7 等待 /api/health"
ok=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:3000/api/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 2
done
if [ "$ok" -ne 1 ]; then
  echo "容器没起来，查看日志：cd $APP_DIR && docker compose logs --tail=100"; exit 1
fi

echo "==> 6/7 确认/申请 HTTPS 证书并切换完整 HTTPS 模板"
# 证书失败要中止部署但不能跳过 7/7 的 cron 安装，否则变成「纯 HTTP 在跑却没有采集/拨测」的半部署
# --webroot 只写证书，不改写 nginx 配置；3-server 结构由 deploy/nginx.conf 单一来源维护。
# certbot --nginx 原本会在续期后 reload；改为 webroot 后必须由 deploy hook 补上。
cat > /etc/letsencrypt/renewal-hooks/deploy/xianbaoju-reload <<'HOOK'
#!/bin/sh
systemctl reload nginx
HOOK
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/xianbaoju-reload
certbot_ok=1
if [ -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  echo "正式证书已存在：step3 已启用完整 HTTPS 模板，跳过申请"
  systemctl enable --now certbot.timer >/dev/null 2>&1 || true
  if ! nginx -t; then
    echo "完整 HTTPS 模板校验失败，稍后将中止部署"
    certbot_ok=0
  fi
else
  if certbot certonly --webroot -w /var/www/certbot -d "$DOMAIN" \
      --non-interactive --agree-tos -m "$EMAIL" --no-eff-email; then
    systemctl enable --now certbot.timer >/dev/null 2>&1 || true
    sed "s/__DOMAIN__/$DOMAIN/g" "$APP_DIR/deploy/nginx.conf" \
      > /etc/nginx/sites-available/xianbaoju
    if ! nginx -t; then
      echo "证书签发后完整 HTTPS 模板校验失败，稍后将中止部署"
      certbot_ok=0
    else
      systemctl reload nginx
      echo "证书已签发，完整 HTTPS 模板已启用，自动续期 timer 已开启"
    fi
  else
    echo "证书申请失败（域名未解析 / 80 未放行 / 备案未通过都会导致）。"
    echo "纯 HTTP 下 HSTS 被浏览器忽略、会话 cookie 可被明文劫持，稍后将中止部署。"
    echo "解析生效后重跑："
    echo "  sudo certbot certonly --webroot -w /var/www/certbot -d $DOMAIN --non-interactive --agree-tos -m $EMAIL --no-eff-email"
    certbot_ok=0
  fi
fi

echo "==> 7/7 安装免费 cron（采集 + 健康拨测 + 自愈 + 完整性 + 过期活动清理；回填已改为按需 API 触发）"
# 拨测日志会带采集源名/停滞明细，先建 0600 文件，避免同机任意用户可读。
# 2026-11-16 扫描 H1：cjx8 HTML 列表源与回填脚本/ cron 已下线，不再创建 backfill 日志。
touch /var/log/xianbaoju-worker.log /var/log/xianbaoju-health.log /var/log/xianbaoju-self-heal.log /var/log/xianbaoju-integrity.log /var/log/xianbaoju-activities-prune.log /var/log/xianbaoju-captcha-prune.log /var/log/xianbaoju-discount-digest.log
chmod 600 /var/log/xianbaoju-worker.log /var/log/xianbaoju-health.log /var/log/xianbaoju-self-heal.log /var/log/xianbaoju-integrity.log /var/log/xianbaoju-activities-prune.log /var/log/xianbaoju-captcha-prune.log /var/log/xianbaoju-discount-digest.log
touch /var/log/xianbaoju-low-price-digest.log
chmod 600 /var/log/xianbaoju-low-price-digest.log
touch /var/log/xianbaoju-official-top-digest.log
chmod 600 /var/log/xianbaoju-official-top-digest.log
touch /var/log/xianbaoju-stats.log
chmod 600 /var/log/xianbaoju-stats.log
touch /var/log/xianbaoju-digest.log
chmod 600 /var/log/xianbaoju-digest.log
chmod +x "$APP_DIR"/deploy/*.sh
# CD 降权 P0：root-only 信任根目录与 HMAC 密钥占位。密钥值由 GitHub Secret 对应的
# 安装流程写入，仓库与脚本都不保存明文；空文件会让 scheduled-deploy.sh fail-closed。
install -d -o root -g root -m 700 /etc/xianbaoju
if [ ! -e /etc/xianbaoju/cd-package.hmac ]; then
  : > /etc/xianbaoju/cd-package.hmac
  chown root:root /etc/xianbaoju/cd-package.hmac
  chmod 600 /etc/xianbaoju/cd-package.hmac
fi
# CD 降权 P0：sudoers 的 * 可匹配 /，evidence-* 之类通配会让 deploy 用户
# 把 manifest 以 root 写进 /etc/sudoers.d 提权。模板只用 40 位 hex 精确参数。
if [ -f /etc/sudoers.d/90-deploy-cd ]; then
  cp -p /etc/sudoers.d/90-deploy-cd "/etc/sudoers.d/90-deploy-cd.bak-$(date -u +%Y%m%dT%H%M%SZ)"
fi
install -o root -g root -m 440 "$APP_DIR/deploy/cd-sudoers.conf" /etc/sudoers.d/90-deploy-cd
visudo -c
cat > /etc/cron.d/xianbaoju <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# 采集：每 5 分钟跑非 cjx8 源；token 由脚本从 .env.local 读，不写进 crontab
*/5 * * * * root $APP_DIR/deploy/worker-cron.sh >> /var/log/xianbaoju-worker.log 2>&1
# cjx8 快通道：每分钟只跑 cjx8 官方 OpenAPI 源；与主通道用不同 flock（源集合不重叠，互不挤掉）
* * * * * root $APP_DIR/deploy/worker-fast-cron.sh >> /var/log/xianbaoju-worker.log 2>&1
# 健康拨测：每分钟检查 stalledSources，连续 2 次异常才告警
* * * * * root $APP_DIR/deploy/health-cron.sh >> /var/log/xianbaoju-health.log 2>&1
# 备份不在这里配：compose 的 backup sidecar 每天跑一次，两套并写同一目录会冲突
# Docker 清理：每次 up --build 都会留下悬空镜像，40G 盘不清会被吃满
15 5 * * * root docker image prune -f --filter "until=168h" >/dev/null 2>&1; docker builder prune -f --filter "until=168h" >/dev/null 2>&1
# 自愈：L1 restart web / L2 up -d+nginx / L3 reboot（ALLOW_REBOOT=1，6 小时冷却）
* * * * * root ALLOW_REBOOT=1 $APP_DIR/deploy/self-heal.sh >> /var/log/xianbaoju-self-heal.log 2>&1
# 完整性：每 10 分钟只读比对源码/nginx/DB，差异只报告不删除
*/10 * * * * root $APP_DIR/deploy/integrity-baseline.sh check >> /var/log/xianbaoju-integrity.log 2>&1
# 详情回填：每日 04:30 全量补全详情（worker API；TOK 运行时从 .env.local 读取，不写进 crontab）
# 本 heredoc 未加引号：运行时变量一律以 \$ 转义，避免安装期被展开成空串
30 4 * * * root TOK=\$(grep -m1 '^WORKER_TOKEN=' $APP_DIR/.env.local | cut -d= -f2- | tr -d '"'); [ -n "\$TOK" ] && curl -s -m 280 -X POST http://127.0.0.1:3000/api/worker/run -H "x-worker-token: \$TOK" -H 'content-type: application/json' -d '{"backfillDetail":50}' >/dev/null 2>&1
# 定时部署：每日 05:00 检查 CD 包并发布
0 5 * * * root $APP_DIR/deploy/scheduled-deploy.sh >> /var/log/xianbaoju-scheduled-deploy.log 2>&1
# 有效性评分：每日 05:30 重算活动/信息有效性分数
30 5 * * * root $APP_DIR/deploy/validity-score-cron.sh >> /var/log/xianbaoju-validity.log 2>&1
# P0-STOP-20261211（主动停用，勿启用）：0 4 prune-noimage
# 0 4 * * * root $APP_DIR/deploy/prune-noimage-cron.sh >> /var/log/xianbaoju-prune.log 2>&1
EOF
chmod 644 /etc/cron.d/xianbaoju
# 过期活动清理独立 cron.d：每日 03:20（UTC+8），只删 is_active=1 且超保留期的行。
# 不并入主 cron.d，避免 CRON_TZ 影响采集/健康/自愈（与 stats-cron.sh 同范式）；
# .env.local 的 ACTIVITIES_PRUNE_ENABLED=0 可紧急停清理，无需 rebuild。
cat > /etc/cron.d/xianbaoju-activities <<EOF_CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CRON_TZ=Asia/Shanghai
20 3 * * * root $APP_DIR/deploy/activities-prune-cron.sh >> /var/log/xianbaoju-activities-prune.log 2>&1
EOF_CRON
chmod 644 /etc/cron.d/xianbaoju-activities
# 验证码票据清理独立 cron.d：每日 03:30（UTC+8），只删已用/过期超 1 小时的行。
# 用独立 CRON_TZ，避免影响主 cron.d；脚本内部从 .env.local 映射 DB_PATH。
cat > /etc/cron.d/xianbaoju-captchas <<EOF_CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CRON_TZ=Asia/Shanghai
30 3 * * * root $APP_DIR/deploy/captcha-prune-cron.sh >> /var/log/xianbaoju-captcha-prune.log 2>&1
EOF_CRON
chmod 644 /etc/cron.d/xianbaoju-captchas
# QQ 群最划算推送独立 cron.d：北京时间 17:00；QMSG_KEY 由容器 env_file 注入，
# 不写进 crontab，也不通过 docker exec -e 暴露给 ps。
cat > /etc/cron.d/xianbaoju-discount-digest <<EOF_CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CRON_TZ=Asia/Shanghai
0 17 * * * root $APP_DIR/deploy/discount-digest-cron.sh >> /var/log/xianbaoju-discount-digest.log 2>&1
EOF_CRON
chmod 644 /etc/cron.d/xianbaoju-discount-digest
# QQ 群最低价推送独立 cron.d：北京时间 19:00；OneBot token 由容器 env_file 注入，
# 不写进 crontab，也不通过 docker exec -e 暴露给 ps。
cat > /etc/cron.d/xianbaoju-low-price-digest <<EOF_CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CRON_TZ=Asia/Shanghai
0 19 * * * root $APP_DIR/deploy/low-price-digest-cron.sh >> /var/log/xianbaoju-low-price-digest.log 2>&1
EOF_CRON
chmod 644 /etc/cron.d/xianbaoju-low-price-digest
# QQ 群三平台热榜 TOP1 推送独立 cron.d：北京时间 07:00；通道凭证由容器 env_file 注入，
# 不写进 crontab，也不通过 docker exec -e 暴露给 ps。
cat > /etc/cron.d/xianbaoju-official-top-digest <<EOF_CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CRON_TZ=Asia/Shanghai
0 7 * * * root $APP_DIR/deploy/official-top-digest-cron.sh >> /var/log/xianbaoju-official-top-digest.log 2>&1
EOF_CRON
chmod 644 /etc/cron.d/xianbaoju-official-top-digest
# 统计快照独立 cron.d：每日 03:10（UTC+8）；与线上一致，脚本内部从 .env.local 映射路径。
cat > /etc/cron.d/xianbaoju-stats <<EOF_CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CRON_TZ=Asia/Shanghai
10 3 * * * root $APP_DIR/deploy/stats-cron.sh >> /var/log/xianbaoju-stats.log 2>&1
EOF_CRON
chmod 644 /etc/cron.d/xianbaoju-stats
# 每日摘要独立 cron.d：每日 08:00（UTC+8）。
cat > /etc/cron.d/xianbaoju-digest <<EOF_CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CRON_TZ=Asia/Shanghai
0 8 * * * root $APP_DIR/deploy/digest-cron.sh >> /var/log/xianbaoju-digest.log 2>&1
EOF_CRON
chmod 644 /etc/cron.d/xianbaoju-digest
# GeoIP 库更新独立 cron.d：每月 1 日 04:00（UTC，与线上原文一致，不设 CRON_TZ）。
cat > /etc/cron.d/xianbaoju-geoip <<EOF_CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
0 4 1 * * root /usr/local/sbin/xianbaoju-geoip-update.sh >> /var/log/nginx/xianbaoju-geoip-update.log 2>&1
EOF_CRON
chmod 644 /etc/cron.d/xianbaoju-geoip
# 出站闸门的 @reboot 持久化：egress-guard.sh check 把 cron.d 的 PATH/SHELL/@reboot
# 三项列为必检。历史上靠手工安装，重装新机必然缺这项导致部署验收 FAIL（2026-11-17 扫描 H3）。
# cron 不继承 /etc/crontab 的 PATH，必须显式写全 /usr/sbin（ip/docker/iptables 在此）。
cat > /etc/cron.d/xianbaoju-egress <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
@reboot root sleep 60 && bash $APP_DIR/deploy/egress-guard.sh apply >/var/log/xianbaoju-egress.log 2>&1
EOF
chmod 644 /etc/cron.d/xianbaoju-egress
# 日志轮转：worker 每 5 分钟、health 每分钟追加，不轮转会无限增长
install -m 644 "$APP_DIR/deploy/logrotate-xianbaoju" /etc/logrotate.d/xianbaoju
systemctl restart cron 2>/dev/null || systemctl restart crond 2>/dev/null || true

if [ "$certbot_ok" -ne 1 ]; then
  echo "证书未签发：定时任务已安装，但站点仍为纯 HTTP、HSTS 不生效，请勿对外宣称已上线。"
  exit 1
fi

echo
echo "部署完成："
echo "  站点：https://$DOMAIN"
echo "  后台：https://$DOMAIN/admin（密码见 $APP_DIR/.env.local 的 ADMIN_PASSWORD）"
echo "  采集日志：/var/log/xianbaoju-worker.log"
echo "  拨测日志：/var/log/xianbaoju-health.log"
echo
echo "还需你补齐（按优先级，页面已支持留空隐藏，不会出现【待填】占位）："
echo "  1. SMTP_USER / SMTP_PASS（QQ 邮箱授权码），不配则用户邮箱登录被拒"
echo "  2. VAPID_SUBJECT 改成真实邮箱；NTFY_TOPIC 填随机串开启异常告警"
echo "  3. NEXT_PUBLIC_LEGAL_ENTITY / CONTACT_EMAIL / ICP_NUMBER：填了才显示主体与备案号"
echo "  4. NEXT_PUBLIC_OG_IMAGE_URL（1200x630 分享图）、GROUP_NUMBER / GROUP_QR_URL、FRIEND_LINKS"
echo "  客服渠道请填 NEXT_PUBLIC_CONTACT_EMAIL / NEXT_PUBLIC_GROUP_NUMBER / NEXT_PUBLIC_GROUP_QR_URL；留空时页脚与免责声明隐藏对应项"
echo "  改 NEXT_PUBLIC_* 后必须重新执行 docker compose --env-file .env.local up -d --build"
echo "  5. 联盟三家键（可选，只影响变现）；Sentry DSN 或外部每分钟 /api/health 拨测"
echo "  6. 采集源授权与图片版权确认；首次备份恢复到测试目录演练一次"
echo "改运行时变量：cd $APP_DIR && docker compose --env-file .env.local up -d"
echo "只有改了 NEXT_PUBLIC_* 才需要重建：cd $APP_DIR && docker compose --env-file .env.local up -d --build"
echo
echo "免费告警：在 .env.local 填 NTFY_TOPIC=随机串，异常会推到 https://ntfy.sh/<topic>"
echo "验证：curl -s -H \"x-worker-token: <.env.local 里的 WORKER_TOKEN>\" https://$DOMAIN/api/health"
