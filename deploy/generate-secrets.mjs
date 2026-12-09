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
  "# ===== 站点展示信息（可选；留空时页面隐藏该字段，绝不显示【待填】占位）=====",
  "# 备案号下号后填 NEXT_PUBLIC_ICP_NUMBER，主体与邮箱建议由法务确认后填写",
  "# 客服渠道：NEXT_PUBLIC_CONTACT_EMAIL / NEXT_PUBLIC_GROUP_NUMBER / NEXT_PUBLIC_GROUP_QR_URL 留空即隐藏；",
  "# 改 NEXT_PUBLIC_* 后必须重新执行 docker compose up -d --build。",
  "NEXT_PUBLIC_SITE_NAME=线报局",
  "NEXT_PUBLIC_LEGAL_ENTITY=",
  "NEXT_PUBLIC_CONTACT_EMAIL=",
  "NEXT_PUBLIC_ICP_NUMBER=",
  "NEXT_PUBLIC_OG_IMAGE_URL=",
  "NEXT_PUBLIC_GROUP_NUMBER=",
  "NEXT_PUBLIC_GROUP_QR_URL=",
  '# JSON 数组，例：[{"name":"某某","url":"https://example.org","desc":"一句话"}]',
  "NEXT_PUBLIC_FRIEND_LINKS=",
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
  `LINK_TOKEN_SECRET=${secret()}`,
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
  "# 填 mailto:你的邮箱 或 https://站点域名；留空时代码回落到 NEXT_PUBLIC_SITE_URL",
  "VAPID_SUBJECT=",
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
  "# ===== 构建镜像源（官方源在国内卡 6+ 分钟，见 BUG经验录 16.5）=====",
  "APT_MIRROR=mirrors.tencentyun.com",
  "NPM_REGISTRY=https://registry.npmmirror.com",
  "",
  "# ===== CSP 灰度与回退（CSP 除 next dev 外默认强制；CSP_ENFORCE 仅兼容保留）=====",
  "# 首次上线建议先设 CSP_REPORT_ONLY=1 观测；确认无违规再清空。",
  "# Trusted Types 生产必须 off：Next 16 / Turbopack 的 chunk 加载器直接 script.src = url，",
  "# 未走 TrustedScriptURL，被 require-trusted-types-for 拦掉后站内导航会整页落到 error boundary",
  "# （2026-11-11 线上实测：首屏正常、一点链接就「线报局暂时不可用」）。",
  "CSP_REPORT_ONLY=",
  "CSP_TRUSTED_TYPES=off",
  "CSP_STYLE_COMPAT=",
  "CSP_ENFORCE=",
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
  "# ===== 联盟转链（全部可选：留空 = 零请求、零写库，不阻塞开站）=====",
  "# 三家平台审核都要求站点域名已可访问；拿到参数后填这里，",
  "# 再跑 npm run affiliate:backfill -- --limit 5 看 dry-run。",
  "JD_UNION_ENABLED=",
  "JD_UNION_APP_KEY=",
  "JD_UNION_APP_SECRET=",
  "JD_UNION_API_URL=https://api.jd.com/routerjson",
  "JD_UNION_SCENE_ID=1",
  "JD_UNION_PID=",
  "JD_UNION_SITE_ID=",
  "JD_UNION_POSITION_ID=",
  "PDD_UNION_ENABLED=",
  "PDD_UNION_CLIENT_ID=",
  "PDD_UNION_CLIENT_SECRET=",
  "PDD_UNION_PID=",
  "TB_UNION_ENABLED=",
  "TB_UNION_APP_KEY=",
  "TB_UNION_APP_SECRET=",
  "TB_UNION_ADZONE_ID=",
  "# TB_UNION_METHOD 由账号权限包决定，代码不猜",
  "TB_UNION_METHOD=",
  "TB_UNION_SESSION=",
  "# TB_MATERIAL_METHOD 由账号权限包决定，代码不猜；留空即关闭物料广告位",
  "# 物料凭据复用 TB_UNION_APP_KEY / TB_UNION_APP_SECRET / TB_UNION_ADZONE_ID",
  "TB_MATERIAL_ENABLED=",
  "TB_MATERIAL_METHOD=",
  "# 唯品会联盟：当前只接 PID 配置，完整转链 API（企业开发者/商务/OAuth）未接入",
  "# 真实 PID 由运维写入部署机 .env.local，不进仓库",
  "VIP_UNION_ENABLED=",
  "VIP_UNION_PID=",
  "",
].join("\n");

fs.writeFileSync(out, content, { encoding: "utf8", mode: 0o600 });
console.log(`已生成：${out}`);
console.log("密钥不打印到终端，请直接用编辑器打开该文件查看。");
console.log("后台密码是 ADMIN_PASSWORD，登录 /admin 用。");
