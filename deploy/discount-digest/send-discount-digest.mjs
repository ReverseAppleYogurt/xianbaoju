#!/usr/bin/env node
/**
 * 每日把最划算榜第一名标题推送到 QQ 群。
 *
 * 在 web 容器内跑：宿主 node_modules 不完整，且 .env.local 由 compose env_file 注入容器；
 * 宿主只需 docker exec 注入 DB_PATH/SITE_URL，不通过 -e 传 QMSG_KEY（避免密钥出现在 ps 参数里）。
 * 用法：node --experimental-strip-types discount-digest/send-discount-digest.mjs [--dry-run|--force]
 * 默认真实发送（cron 依赖此行为）；--dry-run 只看候选与待发文本、不发送不写标记；
 * --force 才忽略当日幂等标记重发。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const root = process.cwd();
const argv = new Set(process.argv.slice(2));
const force = argv.has("--force");
const dryRun = argv.has("--dry-run");

const log = (line) => console.log(`[discount-digest] ${line}`);
const errorText = (err) => (err instanceof Error ? err.message : String(err));

async function main() {
  let db;
  try {
    // 解析器只有一个来源：本脚本不复制折扣判断逻辑，避免榜单与推送口径分叉。
    const [discount, qmsg, formatMod, validity] = await Promise.all([
      import(pathToFileURL(path.join(root, "src/lib/discount.ts")).href),
      import(pathToFileURL(path.join(root, "src/lib/qq-notify.ts")).href),
      import(pathToFileURL(path.join(root, "src/lib/format.ts")).href),
      import(pathToFileURL(path.join(root, "src/lib/post-validity.ts")).href),
    ]);
    const { rankByDiscount } = discount;
    const { resolveQmsgConfig, formatQmsgTitle, sendQmsgGroup } = qmsg;
    const { stampMinutesAgo } = formatMod;
    const { INVALID_HIDE_SCORE } = validity;

    const cfg = resolveQmsgConfig(process.env);
    // dry-run 允许在没有凭证时验证选品与文本；真实发送必须拿到合法配置。
    if (!cfg && !dryRun) {
      log(
        "QMSG_KEY / QMSG_GROUP 未配置或格式不合法，本次不发送；请在 /srv/xianbaoju/.env.local 配置后 docker compose up -d --build 重启"
      );
      // 配置遗漏必须让 cron 日志显示失败，否则每天「成功但不发消息」没人发现。
      return 2;
    }

    const dbPath = path.resolve(root, process.env.DB_PATH ?? "data/zhxb.db");
    if (!fs.existsSync(dbPath)) {
      log(`数据库不存在：${dbPath}`);
      return 1;
    }
    db = new Database(dbPath);
    db.pragma("busy_timeout = 5000");

    // 北京时间取日界：cron 的 CRON_TZ 与这里的幂等键必须同口径，否则跨零点会重发。
    const shanghaiDate = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const sentKey = `discount_digest:sent:${shanghaiDate}`;
    const sentRow = db.prepare("SELECT v FROM channels_meta WHERE k = ?").get(sentKey);
    if (sentRow && !force && !dryRun) {
      log(`北京时间 ${shanghaiDate} 今日已发送，跳过（--force 可重发）`);
      return 0;
    }

    const since = stampMinutesAgo(60 * 24);
    const now = stampMinutesAgo(0);
    const rows = db
      .prepare(
        `SELECT id, title, content, coupon, price, price_flag, published_at
           FROM posts
          WHERE status = 'published'
            AND published_at >= ?
            AND (expires_at = '' OR expiry_confidence <> 2 OR expires_at > ?)
            AND invalid_score < ?
          ORDER BY id DESC
          LIMIT 20000`
      )
      .all(since, now, INVALID_HIDE_SCORE);

    const first = rankByDiscount(rows, 1)?.[0];
    if (!first) {
      log(`近 24h 候选 ${rows.length} 条，但没有可解析原价与券后价的第一名，跳过`);
      return 0;
    }

    const title = formatQmsgTitle(String(first.title ?? ""));
    if (!title) {
      log(`第一名 #${first.id} 标题清洗后为空（Qmsg 禁 URL/IPv4/连续数字），跳过`);
      return 0;
    }
    const message = `线报局今日最划算：${title}`;

    if (dryRun) {
      log(`mode=DRY-RUN 候选=${rows.length} 第一名=#${first.id}`);
      log(`将发送：${message}`);
      log("未发送，未写幂等标记（去掉 --dry-run 即真实发送；--force 可覆盖当日标记）");
      return 0;
    }

    const result = await sendQmsgGroup(message, cfg);
    if (!result.ok) {
      log(`发送失败：${result.error ?? "未知错误"}`);
      return 1;
    }

    const stamp = stampMinutesAgo(0);
    db.prepare("INSERT OR REPLACE INTO channels_meta (k, v) VALUES (?, ?)").run(
      sentKey,
      JSON.stringify({ msgId: result.msgId, title, stamp })
    );
    log(`发送成功 msgId=${result.msgId}；已写幂等标记 ${sentKey}`);
    return 0;
  } catch (err) {
    log(`数据/运行错误：${errorText(err)}`);
    return 1;
  } finally {
    try {
      db?.close();
    } catch (err) {
      log(`关闭数据库失败：${errorText(err)}`);
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    log(`未捕获错误：${errorText(err)}`);
    process.exitCode = 1;
  });
