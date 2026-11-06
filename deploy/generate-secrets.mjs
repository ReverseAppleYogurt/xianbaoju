#!/usr/bin/env node
/**
 * 生成生产环境配置 deploy/.env.production。
 *
 * 全部密钥都在本机随机生成，VAPID 用已安装的 web-push 生成，
 * 不需要注册任何账号、不产生任何费用。
 *
 *   node deploy/generate-secrets.mjs            # 首次生成
 *   node deploy/generate-secrets.mjs --force    # 重生成（会作废旧会话和旧推送订阅）
 *
 * 注意：NEXT_PUBLIC_* 在 docker build 时内联进客户端 bundle，
 * 改完必须重新执行 docker compose up -d --build 才生效。
 */
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const webpush = require("web-push");
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, ".env.production");

if (fs.existsSync(out) && !process.argv.includes("--force")) {
  console.error(`${out} 已存在，拒绝覆盖。确认要作废全部密钥请加 --force`);
  process.exit(1);
}

const secret = (bytes = 48) => randomBytes(bytes).toString("base64url");
const vapid = webpush.generateVAPIDKeys();
const domain = process.env.SITE_DOMAIN || "xianbaoju.com";

const content = [
  "# 线报局 · 生产环境配置（含真实密钥，禁止提交到 git，见 .gitignore）",
  "# 由 deploy/generate-secrets.mjs 生成；上线时由 deploy/setup-server.sh 复制为项目根 .env.local",
  "",
  "# ===== 站点：上线前改成你真实注册的 https 域名 =====",
  `NEXT_PUBLIC_SITE_URL=https://${domain}`,
  "",
  "# ===== 数据库 / 备份（容器里由 docker-compose.yml 覆盖为同一组路径）=====",
  "DB_PATH=/app/data/zhxb.db",
  "BACKUP_DIR=/backups",
  "",
  "# ===== 后台与鉴权 =====",
  `ADMIN_PASSWORD=${secret(24)}`,
  `ADMIN_SECRET=${secret()}`,
  `USER_SECRET=${secret()}`,
  `WORKER_TOKEN=${secret()}`,
  "",
  "# ===== 采集：内置调度器不可靠，改由 deploy/worker-cron.sh 每 5 分钟打接口 =====",
  "DISABLE_SCHEDULER=1",
  "SEED_DEMO=",
  "# 可选：微博登录 Cookie（免费，配了才能拉博主时间线；不配走访客搜索）",
  "WEIBO_COOKIE=",
  "SITE_TZ=Asia/Shanghai",
  "TZ_OFFSET=",
  "ALLOW_PRIVATE_SOURCES=",
  "",
  "# ===== Web Push：VAPID 本地生成，免费。两个公钥必须是同一个值 =====",
  `VAPID_PUBLIC_KEY=${vapid.publicKey}`,
  `NEXT_PUBLIC_VAPID_PUBLIC_KEY=${vapid.publicKey}`,
  `VAPID_PRIVATE_KEY=${vapid.privateKey}`,
  "# 改成你的真实邮箱，否则部分浏览器推送服务会拒绝",
  "VAPID_SUBJECT=mailto:admin@example.com",
  "",
  "# ===== AI 标题重写：留空 = 走免费的规则版标题，配 key 才开始计费 =====",
  "AI_API_KEY=",
  "AI_BASE_URL=https://api.deepseek.com/v1",
  "AI_MODEL=deepseek-chat",
  "",
  "# ===== 运维 =====",
  "TRUST_PROXY=nginx",
  "MAX_SSE_CLIENTS=500",
  "MAX_SSE_PER_IP=6",
  "SLOW_QUERY_MS=50",
  "",
  "# ===== 邮箱验证码登录：免费方案用 QQ 邮箱 SMTP 授权码 =====",
  "# 生产未配 SMTP_HOST 会直接拒绝邮箱登录。",
  "# 取法：mail.qq.com → 设置 → 账户 → 开启 IMAP/SMTP 服务 → 生成授权码",
  "# SMTP_USER 填完整邮箱（如 12345@qq.com），SMTP_PASS 填 16 位授权码（不是 QQ 密码），",
  "# SMTP_FROM 留空时自动用 SMTP_USER。",
  "SMTP_HOST=smtp.qq.com",
  "SMTP_PORT=465",
  "SMTP_USER=",
  "SMTP_PASS=",
  "SMTP_FROM=",
  "",
  "# ===== 免费告警：ntfy.sh 公开 topic，无需注册 =====",
  "# 填一个别人猜不到的随机 topic 名即开启推送告警；留空则只写日志。",
  "# 例：NTFY_TOPIC=xianbaoju-alert-8f3c2a",
  "NTFY_TOPIC=",
  "",
].join("\n");

fs.writeFileSync(out, content, { encoding: "utf8", mode: 0o600 });
console.log(`已生成：${out}`);
console.log("密钥不打印到终端，请直接用编辑器打开该文件查看。");
console.log("后台密码是 ADMIN_PASSWORD，登录 /admin 用。");
