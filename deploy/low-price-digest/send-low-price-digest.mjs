#!/usr/bin/env node
/**
 * 每天北京时间 19:00 把近 24h 最低价榜第一名（且必须已成功转链）推到 QQ 群。
 * 正文优先发帖子 content（可转链 raw_url 替换为站内 /go/{linkId}，末尾带原文链接行 /p/{postId}）；
 * content 为空或超长时回落「标题 + 站内推广链」两段式。
 *
 * 在 web 容器内跑：宿主 node_modules 不完整，且 .env.local 由 compose env_file 注入容器；
 * 宿主只注入 DB_PATH/SITE_URL，不通过 docker exec -e 传 ONEBOT_TOKEN（避免密钥出现在 ps 参数里）。
 * 用法：node --experimental-strip-types low-price-digest/send-low-price-digest.mjs [--dry-run|--force] [--source=cron|manual]
 * 默认真实发送（cron 依赖此行为）；--dry-run 只看候选与待发文本、不发送不写标记；
 * --force 只忽略当前 source 的当日幂等标记，manual 真发不会占用 cron 的 19:00 名额。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const root = process.cwd();
const argv = process.argv.slice(2);
const force = argv.includes("--force");
const dryRun = argv.includes("--dry-run");
const sourceArg = argv.find((arg) => arg.startsWith("--source="));
const source = sourceArg
  ? sourceArg.slice("--source=".length)
  : (process.env.DIGEST_SOURCE ?? "cron").trim();

const log = (line) => console.log(`[low-price-digest] ${line}`);
const errorText = (err) => (err instanceof Error ? err.message : String(err));

// pending 占位的租约窗口（分钟）：超过此时长仍为 pending 视为上一实例硬崩溃残留，
// 才允许下一轮原子接管；窗口内的 fresh pending 与任何已完成标记一律不抢占。
const RUN_LEASE_MINUTES = 5;

/**
 * 发送前原子占位：单事务内先抢空键，冲突时仅当已有值是过期（stamp 早于租约窗口）
 * 的 pending 占位才覆盖接管，避免重叠执行/崩溃后重复推群，也不回退已完成标记。
 * --force 走单条 UPSERT 无条件覆盖。
 */
function claimSentKey(db, key, force, stamp, leaseCutoff) {
  const claim = JSON.stringify({ pending: true, stamp });
  if (force) {
    return db
      .prepare(
        `INSERT INTO channels_meta (k, v) VALUES (?, ?)
         ON CONFLICT(k) DO UPDATE SET v = excluded.v`
      )
      .run(key, claim).changes === 1
      ? claim
      : null;
  }
  // BEGIN IMMEDIATE 让「插入 + 过期 pending 回收」对其他连接原子可见。
  return db
    .transaction(() => {
      const inserted =
        db
          .prepare(
            `INSERT INTO channels_meta (k, v) VALUES (?, ?)
           ON CONFLICT(k) DO NOTHING`
          )
          .run(key, claim).changes === 1;
      if (inserted) return claim;
      const recovered =
        db
          .prepare(
            `UPDATE channels_meta SET v = ?
            WHERE k = ?
              AND json_valid(v)
              AND json_extract(v, '$.pending') = 1
              AND json_extract(v, '$.stamp') < ?`
          )
          .run(claim, key, leaseCutoff).changes === 1;
      return recovered ? claim : null;
    })
    .immediate();
}

/** 发送失败时只释放自己抢占的占位，让后续重试仍可发送。 */
function releaseClaim(db, key, claim) {
  db.prepare(`DELETE FROM channels_meta WHERE k = ? AND v = ?`).run(key, claim);
}

/** 用发送结果替换占位；若占位已被其它实例改写则不覆盖对方标记。 */
function finalizeClaim(db, key, claim, value) {
  return (
    db.prepare(`UPDATE channels_meta SET v = ? WHERE k = ? AND v = ?`).run(value, key, claim)
      .changes === 1
  );
}

async function main() {
  let db;
  try {
    if (source !== "cron" && source !== "manual") {
      log(`source 只支持 cron 或 manual，收到：${source}`);
      return 2;
    }

    // 排序与文案都复用 src/lib 纯函数，脚本内不复制一套价格解析/清洗逻辑。
    const [priceRank, qmsg, formatMod, validity] = await Promise.all([
      import(pathToFileURL(path.join(root, "src/lib/price-rank.ts")).href),
      import(pathToFileURL(path.join(root, "src/lib/qq-notify.ts")).href),
      import(pathToFileURL(path.join(root, "src/lib/format.ts")).href),
      import(pathToFileURL(path.join(root, "src/lib/post-validity.ts")).href),
    ]);
    const { rankLowestPrices, lowPriceCandidatePredicate, pickDigestTarget } = priceRank;
    const {
      resolveOnebotConfig,
      buildLowPriceMessage,
      buildLowPriceContentMessage,
      sendOnebotGroup,
      lowPriceDigestSentKey,
    } = qmsg;
    const { stampMinutesAgo } = formatMod;
    const { INVALID_HIDE_SCORE } = validity;

    const cfg = resolveOnebotConfig(process.env);
    // dry-run 允许在没有凭证时验证选品与文本；真实发送必须拿到合法配置。
    if (!cfg && !dryRun) {
      log(
        "ONEBOT_API_BASE / ONEBOT_GROUP_ID 未配置或格式不合法，本次不发送；" +
          "请在 /srv/xianbaoju/.env.local 配置后 docker compose --env-file .env.local up -d 重启" +
          "（ONEBOT_TOKEN 可为空）"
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
    const sentKey = lowPriceDigestSentKey(shanghaiDate, source);

    const since = stampMinutesAgo(60 * 24);
    const now = stampMinutesAgo(0);
    // 与页面同口径：JOIN channels 排除孤儿帖，候选集不设 LIMIT，
    // 否则库内价低但发布时间早的行会被截掉，真正券后价第一名就丢了。
    // 额外带出「可结算推广链」id：日报只送已成功转链的候选，发 /p/ 详情页不保证佣金。
    const rows = db
      .prepare(
        `SELECT p.id, p.title, p.content, p.coupon, p.price, p.price_flag, p.published_at,
                (SELECT l.id FROM post_links l
                  WHERE l.post_id = p.id AND l.provider <> '' AND l.is_broken = 0
                  ORDER BY l.id ASC LIMIT 1) AS affiliate_link_id
           FROM posts p JOIN channels c ON c.id = p.channel_id
          WHERE ${lowPriceCandidatePredicate("p")}
          ORDER BY p.id DESC`
      )
      .all(since, now, INVALID_HIDE_SCORE);

    const target = pickDigestTarget(rankLowestPrices(rows, rows.length));
    if (!target) {
      log(
        `近 24h 候选 ${rows.length} 条，但没有任何一条带可结算推广链；` +
          "不发站内详情页链接（否则群里点开拿不到佣金）"
      );
      return 0;
    }
    const first = target.post;
    const linkId = target.linkId;

    const siteUrl = process.env.SITE_URL ?? "https://xianbaoju.com";
    const title = String(first.title ?? "");
    // 2026-12-31 人类授权改版：正文优先模式——取该帖全部可结算链接行，把 content 里
    // 能转链的 raw_url 替换成站内 /go/{linkId}（佣金归我方）；content 为空或超长时
    // 回落旧两段式（同样带原文链接行）。只新增这条链接行查询，候选 SQL 不动。
    const links = db
      .prepare(
        `SELECT id, raw_url FROM post_links
          WHERE post_id = ? AND provider <> '' AND is_broken = 0
          ORDER BY id ASC`
      )
      .all(first.id)
      .map((row) => ({ rawUrl: String(row.raw_url ?? ""), linkId: Number(row.id) }));
    const content = String(first.content ?? "");
    const contentMessage = buildLowPriceContentMessage(content, siteUrl, first.id, links);
    const contentMode = contentMessage ? "content" : "fallback";
    const message = contentMessage || buildLowPriceMessage(title, siteUrl, linkId, first.id);
    if (!message) {
      log(`第一名 #${first.id} 标题清洗后为空或 SITE_URL 不合法，跳过`);
      return 0;
    }

    if (dryRun) {
      log(
        `mode=DRY-RUN 候选=${rows.length} 第一名=#${first.id} 推广链=${linkId} 到手价=${first.finalPrice} 正文模式=${contentMode}`
      );
      log(`将发送：${message.replace(/\n/g, "\\n")}`);
      log("未发送，未写幂等标记（去掉 --dry-run 即真实发送；--force 可覆盖当日标记）");
      return 0;
    }

    // 发送前原子占位抢占：先查后写在重叠执行或崩溃后会重复推群
    const stamp = stampMinutesAgo(0);
    const claim = claimSentKey(db, sentKey, force, stamp, stampMinutesAgo(RUN_LEASE_MINUTES));
    if (!claim) {
      log(`北京时间 ${shanghaiDate} source=${source} 今日已发送，跳过（--force 可重发）`);
      return 0;
    }

    // 发送外层兜底：异常时只释放属于本实例的占位（DELETE ... WHERE k = ? AND v = ?），
    // 不触碰其它 source 或已完成的标记；进程硬崩溃残留的 pending 占位超过
    // RUN_LEASE_MINUTES 租约后由下一轮 claimSentKey 原子接管（也可人工 --force）。
    try {
      const result = await sendOnebotGroup(message, cfg);
      if (!result.ok) {
        releaseClaim(db, sentKey, claim);
        log(`发送失败：${result.error ?? "未知错误"}`);
        return 1;
      }

      if (
        !finalizeClaim(
          db,
          sentKey,
          claim,
          JSON.stringify({
            messageId: result.messageId,
            title,
            postId: first.id,
            linkId,
            finalPrice: first.finalPrice,
            stamp,
          })
        )
      ) {
        log("幂等标记在发送期间被其它实例改写，保留现有标记");
        return 0;
      }
      log(
        `发送成功 source=${source} messageId=${result.messageId} postId=${first.id} linkId=${linkId}；` +
          `已写幂等标记 ${sentKey}`
      );
      return 0;
    } catch (err) {
      try {
        releaseClaim(db, sentKey, claim);
      } catch (releaseErr) {
        log(`释放占位失败：${errorText(releaseErr)}`);
      }
      throw err;
    }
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
