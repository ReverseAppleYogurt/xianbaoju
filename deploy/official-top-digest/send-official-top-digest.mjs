#!/usr/bin/env node
/**
 * 每天北京时间 07:00 把官方热榜三平台（京东/淘宝/拼多多）rank=1 的帖子推送到 QQ 群。
 *
 * 在 web 容器内跑：宿主 node_modules 不完整，且 .env.local 由 compose env_file 注入容器；
 * 宿主只注入 DB_PATH/SITE_URL，不通过 docker exec -e 传 QMSG_KEY/ONEBOT_TOKEN（避免密钥出现在 ps 参数里）。
 * 用法：node --experimental-strip-types official-top-digest/send-official-top-digest.mjs [--dry-run|--force] [--source=cron|manual]
 * 默认真实发送（cron 依赖此行为）；--dry-run 只看候选与待发文本、不发送不写标记；
 * --force 只忽略当前 source 的当日幂等标记，manual 真发不会占用 cron 的 07:00 名额。
 *
 * 选品口径：official-rank 频道内 source_name=线报局 · 官方热榜、status='published'、未过期的帖子里，
 * 按标题前缀 `${listName}TOP1｜` 各取最新一条（posts.platform 存中文名，选品只能用标题前缀判断）。
 * 三平台各自独立：2/3 个有结果也照发，0 个跳过（exit 0）。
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

const log = (line) => console.log(`[official-top-digest] ${line}`);
const errorText = (err) => (err instanceof Error ? err.message : String(err));

// pending 占位的租约窗口（分钟）：超过此时长仍为 pending 视为上一实例硬崩溃残留，
// 才允许下一轮原子接管；窗口内的 fresh pending 与任何已完成标记一律不抢占。
const RUN_LEASE_MINUTES = 5;

// 与 src/lib/official-rank.ts 的 OFFICIAL_RANK_SOURCE_NAME / JD/TB/PDD_OFFICIAL_LIST_NAME 同值；
// 本脚本只依赖 qq-notify 纯函数，常量在此内联（official-rank.ts 会牵出采集依赖，不宜在容器内整包引入）。
const OFFICIAL_RANK_SOURCE_NAME = "线报局 · 官方热榜";
const OFFICIAL_TOP_LISTS = ["京东热销榜", "淘宝热销精选", "拼多多热销榜"];

// 站点墙钟（UTC+8）stamp，与 src/lib/format.ts 的 siteClock 同口径；北京时间日界
// （toLocaleDateString sv-SE + Asia/Shanghai）与 cron 的 CRON_TZ 必须一致，否则跨零点会重发。
const pad = (n) => String(n).padStart(2, "0");
const stampMinutesAgo = (minutes) => {
  const d = new Date(Date.now() - minutes * 60_000 + 8 * 3_600_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(
    d.getUTCHours()
  )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};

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

    const {
      resolveQmsgConfig,
      resolveOnebotConfig,
      buildOfficialTopDigestMessage,
      buildOfficialTopQmsgMessage,
      sendQmsgGroup,
      sendOnebotGroup,
      officialTopDigestSentKey,
    } = await import(pathToFileURL(path.join(root, "src/lib/qq-notify.ts")).href);

    const qmsgCfg = resolveQmsgConfig(process.env);
    const onebotCfg = resolveOnebotConfig(process.env);
    // dry-run 允许在没有凭证时验证选品与文本；真实发送必须至少有一条可用通道。
    if (!qmsgCfg && !onebotCfg && !dryRun) {
      log(
        "QMSG_* / ONEBOT_* 均不可用，本次不发送；请在 /srv/xianbaoju/.env.local 配置后 docker compose --env-file .env.local up -d --build 重启"
      );
      // 配置遗漏必须让 cron 日志显示失败，否则每天「成功但不发消息」没人发现。
      return 2;
    }
    if (dryRun) {
      log(`配置检查：qmsg=${qmsgCfg ? "可用" : "不可用"} onebot=${onebotCfg ? "可用" : "不可用"}`);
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
    const sentKey = officialTopDigestSentKey(shanghaiDate, source);

    const now = stampMinutesAgo(0);
    // 对三个 listName 各取最新一条 rank=1：platform 列存中文名不可靠，选品用标题前缀判断。
    // 带出该帖第一条可结算推广链 id：有则发 /go/{linkId}，无则回落 /p/{postId}。
    const pickTop1 = db.prepare(
      `SELECT p.id, p.title, p.price,
              (SELECT l.id FROM post_links l
                WHERE l.post_id = p.id AND l.provider <> '' AND l.is_broken = 0
                ORDER BY l.id ASC LIMIT 1) AS affiliate_link_id
         FROM posts p JOIN channels c ON c.id = p.channel_id
        WHERE c.slug = 'official-rank'
          AND p.source_name = ?
          AND p.status = 'published'
          AND (p.expires_at = '' OR p.expiry_confidence <> 2 OR p.expires_at > ?)
          AND p.title LIKE ?
        ORDER BY p.published_at DESC, p.id DESC
        LIMIT 1`
    );

    const items = [];
    for (const listName of OFFICIAL_TOP_LISTS) {
      const row = pickTop1.get(OFFICIAL_RANK_SOURCE_NAME, now, `${listName}TOP1｜%`);
      if (!row) {
        log(`${listName} TOP1 暂无未过期候选，跳过该平台`);
        continue;
      }
      items.push({
        title: String(row.title ?? ""),
        price: row.price,
        listName,
        linkId: row.affiliate_link_id,
        postId: row.id,
      });
    }
    if (items.length === 0) {
      log("三平台均无未过期的 TOP1 候选，跳过");
      return 0;
    }

    const siteUrl = process.env.SITE_URL ?? "https://xianbaoju.com";
    // Qmsg 3.0 禁 URL，只能用剥离后的纯标题文案；OneBot 走带可点击链接的完整文案。
    const qmsgMessage = buildOfficialTopQmsgMessage(items);
    const onebotMessage = buildOfficialTopDigestMessage(items, siteUrl);
    const canSendQmsg = Boolean(qmsgCfg && qmsgMessage);
    const canSendOnebot = Boolean(onebotCfg && onebotMessage);
    if (!qmsgMessage && !onebotMessage) {
      log("候选标题清洗后全部为空或 SITE_URL 不合法，跳过");
      return 0;
    }
    if (!dryRun && !canSendQmsg && !canSendOnebot) {
      log("当前可用通道无可发送文案，跳过");
      return 0;
    }

    if (dryRun) {
      log(
        `mode=DRY-RUN 候选=${items.length} 平台=[${items
          .map((item) => `${item.listName}#${item.postId}`)
          .join(", ")}]`
      );
      log(`将发送（Qmsg）：${qmsgMessage.replace(/\n/g, "\\n")}`);
      log(`将发送（OneBot）：${onebotMessage.replace(/\n/g, "\\n")}`);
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
      let channel = "";
      let messageId;
      if (qmsgCfg && qmsgMessage) {
        const qmsgResult = await sendQmsgGroup(qmsgMessage, qmsgCfg);
        if (qmsgResult.ok) {
          channel = "qmsg";
          messageId = qmsgResult.msgId;
        } else {
          log(`Qmsg 发送失败：${qmsgResult.error ?? "未知错误"}`);
        }
      }
      if (!channel && onebotCfg && onebotMessage) {
        const onebotResult = await sendOnebotGroup(onebotMessage, onebotCfg);
        if (onebotResult.ok) {
          channel = "onebot";
          messageId = onebotResult.messageId;
        } else {
          log(`OneBot 发送失败：${onebotResult.error ?? "未知错误"}`);
        }
      }
      if (!channel) {
        releaseClaim(db, sentKey, claim);
        log("Qmsg 与 OneBot 均发送失败，本次不写幂等标记");
        return 1;
      }

      const idField = channel === "qmsg" ? "msgId" : "messageId";
      const posts = items.map((item) => ({
        postId: Number(item.postId),
        linkId: Number(item.linkId) > 0 ? Number(item.linkId) : undefined,
        listName: item.listName,
        title: item.title,
      }));
      if (
        !finalizeClaim(
          db,
          sentKey,
          claim,
          JSON.stringify({ channel, [idField]: messageId, posts, stamp })
        )
      ) {
        log("幂等标记在发送期间被其它实例改写，保留现有标记");
        return 0;
      }
      log(
        `发送成功 source=${source} channel=${channel} ${idField}=${messageId} 平台=${posts
          .map(
            (post) => `${post.listName}#${post.postId}${post.linkId ? `/go/${post.linkId}` : "/p"}`
          )
          .join(", ")}；已写幂等标记 ${sentKey}`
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
