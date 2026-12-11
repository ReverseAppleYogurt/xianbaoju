#!/usr/bin/env node
/**
 * 清理「无图帖」：posts.image 为空且没有 post_images 图集的帖子，连同子表一起删。
 *
 * 背景：docs/BUG经验录.md 21.3 — 历史上无图帖长期留库（线上实测约 4.5 万条），
 * 用户 2026-11-20 决定全删。本脚本按该决策实现，默认 DRY-RUN，必须 --apply 才写库。
 *
 * 用法：
 *   node scripts/prune-noimage-posts.mjs                 # dry-run，只统计不删
 *   node scripts/prune-noimage-posts.mjs --apply         # 真删（自动先做在线备份）
 *   node scripts/prune-noimage-posts.mjs --apply --keep-backups 3   # 保留最近 3 份备份，更旧的轮转删除（默认 3）
 *
 * 安全约束（经独立评审加固）：
 * - 待删集合固定为 image 为空「且」无 post_images 的帖子 —— 有图集的帖子不动，避免图库变孤儿。
 * - 豁免三类帖子：fingerprint LIKE 'manual-%'（手工活动帖）、status='draft'（草稿）、is_pinned=1（置顶）。
 *   计数、子表统计、候选采集、逐条重校验共用同一个 PRUNE_WHERE，避免条件漂移。
 * - 每批删除前**逐条重校验**条件（TOCTOU 防护）：采集期间补了图/评论的帖子会被跳过，不误删。
 * - 每批把实际删除的 id 落盘到 --journal 文件，失败可按清单精确回滚。
 * - 删除前用 SQLite 在线备份 API 落一致快照（含 WAL）、chmod 600，失败即中止。
 * - 先删 7 张子表（post_links/link_clicks/comments/favorites/read_marks/push_logs/post_images）
 *   再删 posts，全程单事务；FTS 由 posts_fts_ai/au/ad 触发器自动同步，删后校验计数一致。
 * - busy_timeout=30000 容忍采集长事务；分批提交 + checkpoint 避免长锁。
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const file = path.resolve(root, process.env.DB_PATH ?? "data/zhxb.db");
const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const outIdx = argv.indexOf("--out");
const outFile = outIdx >= 0 ? argv[outIdx + 1] : null;
const journalIdx = argv.indexOf("--journal");
const journalFile =
  journalIdx >= 0
    ? argv[journalIdx + 1]
    : path.join(root, "artifacts", `prune-noimg-journal-${Date.now()}.jsonl`);
const batchSize = 500;

if (!fs.existsSync(file)) {
  console.error(`[prune-noimg] 找不到 ${file}（可用 DB_PATH 指定）`);
  process.exit(1);
}

const lines = [];
const log = (s) => {
  const line = String(s);
  lines.push(line);
  console.log(line);
};
const flushOut = () => {
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, lines.join("\n") + "\n");
  }
};

// 待删条件：image 为空且无 post_images，并豁免 manual/draft/pinned（四处共用同一 SQL 片段）
export const PRUNE_WHERE = `(p.image is null or p.image='') and not exists(select 1 from post_images i where i.post_id=p.id) and (p.fingerprint is null or not (p.fingerprint like 'manual-%')) and (p.status is null or not (p.status = 'draft')) and (p.is_pinned is null or not (p.is_pinned = 1))`;
const childTables = [
  "post_links",
  "link_clicks",
  "comments",
  "favorites",
  "read_marks",
  "push_logs",
  "post_images",
];

const db = new Database(file);
try {
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 30000");
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const sizeBefore = fs.statSync(file).size;

  const totalPosts = one("select count(*) n from posts").n;
  const targets = one(`select count(*) n from posts p where ${PRUNE_WHERE}`).n;
  const childCounts = {};
  for (const t of childTables) {
    const n = one(
      `select count(*) n from ${t} where post_id in (select id from posts p where ${PRUNE_WHERE})`
    ).n;
    childCounts[t] = n;
  }
  const ftsBefore = one("select count(*) n from posts_fts").n;

  log(`[prune-noimg] mode=${apply ? "APPLY" : "DRY-RUN"} db=${file}`);
  log(
    `  posts 总数=${totalPosts}  待删无图帖=${targets}  占比=${((targets / totalPosts) * 100).toFixed(1)}%  posts_fts=${ftsBefore}`
  );
  log(`  连带子表命中: ${JSON.stringify(childCounts)}`);

  if (!apply || targets === 0) {
    log(apply ? "  无可删记录，跳过。" : "  DRY-RUN：未删任何业务数据。加 --apply 才会真删。");
    flushOut();
  } else {
    // 在线备份（含 WAL），chmod 600，校验大小，失败即中止
    const backup = `${file}.bak-noimg-${Date.now()}`;
    log(`  在线备份 -> ${backup}`);
    const reader = new Database(file, { readonly: true, fileMustExist: true });
    try {
      await reader.backup(backup);
    } finally {
      reader.close();
    }
    fs.chmodSync(backup, 0o600);
    const bsz = fs.statSync(backup).size;
    if (bsz < 1024) throw new Error(`备份文件异常（${bsz} B），中止`);
    log(`  备份完成 size=${bsz} mode=600`);

    // 备份轮转：保留最近 keepBackups 份，删更旧的，避免每日定时跑撑满磁盘
    const keepBackups = Number(argv[argv.indexOf("--keep-backups") + 1]) || 3;
    const dataDir = path.dirname(file);
    const oldBackups = fs
      .readdirSync(dataDir)
      .filter((n) => /\.bak-noimg-\d+$/.test(n))
      .map((n) => ({ n, t: fs.statSync(path.join(dataDir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t); // 新 -> 旧
    const toRemove = oldBackups.slice(keepBackups);
    for (const b of toRemove) {
      try {
        fs.unlinkSync(path.join(dataDir, b.n));
        log(`  轮转删除旧备份 ${b.n}`);
      } catch (e) {
        log(`  !! 轮转删除失败 ${b.n}: ${e.message}（不阻断）`);
      }
    }
    if (toRemove.length === 0 && oldBackups.length <= keepBackups) {
      log(`  备份轮转：当前 ${oldBackups.length} 份，保留上限 ${keepBackups}，无需删除`);
    }

    // 逐批：先取候选 id，再在事务内**逐条重校验**条件（防并发补图/评论误删）
    const ids = db
      .prepare(`select p.id from posts p where ${PRUNE_WHERE} order by p.id`)
      .all()
      .map((r) => r.id);
    const stillTarget = db.prepare(`select 1 from posts p where p.id=? and ${PRUNE_WHERE}`);
    const delChild = Object.fromEntries(
      childTables.map((t) => [t, db.prepare(`delete from ${t} where post_id = ?`)])
    );
    const delPost = db.prepare("delete from posts where id = ?");
    const deletedIds = [];
    const skippedIds = [];
    const childDeleted = Object.fromEntries(childTables.map((t) => [t, 0]));

    fs.mkdirSync(path.dirname(journalFile), { recursive: true });
    fs.writeFileSync(journalFile, ""); // 空文件：即使中途崩溃也有审计锚点

    // 单批删除：局部计数，成功提交后才由调用方合并 —— 重试时不会重复累加
    const runBatch = db.transaction((batch) => {
      const batchDeleted = [];
      const batchSkipped = [];
      const batchChild = Object.fromEntries(childTables.map((t) => [t, 0]));
      for (const id of batch) {
        if (!stillTarget.get(id)) {
          batchSkipped.push(id); // 并发补了图/评论，跳过
          continue;
        }
        for (const t of childTables) batchChild[t] += delChild[t].run(id).changes;
        delPost.run(id);
        batchDeleted.push(id);
      }
      return { batchDeleted, batchSkipped, batchChild };
    });

    let busyRetries = 0;
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = ids.slice(i, i + batchSize);
      let result = null;
      // 采集 cron 每分钟/每 5 分钟持写锁；SQLITE_BUSY 时指数退避重试，不直接崩
      for (let attempt = 0; attempt < 12; attempt++) {
        try {
          result = runBatch(batch);
          break;
        } catch (e) {
          const busyCodes = ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_BUSY_RECOVERY"];
          if (!busyCodes.includes(e.code)) throw e;
          busyRetries++;
          const waitMs = Math.min(500 * 2 ** attempt, 15000);
          log(`  SQLITE_BUSY，等待 ${waitMs}ms 后重试（第 ${attempt + 1}/12 次）`);
          // Node 主线程不能 Atomics.wait，用异步 sleep 让出事件循环（本文件为 ESM，支持顶层 await）
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
      }
      if (!result)
        throw new Error(
          `批次 ${Math.floor(i / batchSize) + 1} 重试 12 次仍 SQLITE_BUSY，中止（已完成批次需配合 .bak-noimg-* 备份回滚）`
        );

      deletedIds.push(...result.batchDeleted);
      skippedIds.push(...result.batchSkipped);
      for (const t of childTables) childDeleted[t] += result.batchChild[t];
      // 逐批落盘已删 id（失败可精确回滚）
      fs.appendFileSync(
        journalFile,
        result.batchDeleted
          .map((id) => JSON.stringify({ id, at: new Date().toISOString() }))
          .join("\n") + (result.batchDeleted.length ? "\n" : "")
      );
      db.pragma("wal_checkpoint(PASSIVE)");
      log(
        `  批次 ${Math.floor(i / batchSize) + 1}: 本批删 ${result.batchDeleted.length} / 累计跳过 ${skippedIds.length} / 累计删 ${deletedIds.length}/${targets}`
      );
    }

    db.pragma("wal_checkpoint(TRUNCATE)");
    const after = one("select count(*) n from posts").n;
    const ftsAfter = one("select count(*) n from posts_fts").n;
    const sizeAfter = fs.statSync(file).size;
    log(
      `  完成：posts ${totalPosts} -> ${after}（实际删 ${deletedIds.length}，跳过 ${skippedIds.length}）`
    );
    log(`  子表实删: ${JSON.stringify(childDeleted)}`);
    log(`  SQLITE_BUSY 重试次数: ${busyRetries}`);
    log(`  FTS: ${ftsBefore} -> ${ftsAfter}（应等于 posts 差）`);
    log(`  文件 ${(sizeBefore / 1048576).toFixed(2)} MB -> ${(sizeAfter / 1048576).toFixed(2)} MB`);
    log(`  备份: ${backup}（回滚：停服 -> cp 备份覆盖主库 -> 重启）`);
    log(`  已删 id 清单: ${journalFile}`);
    if (ftsAfter !== ftsBefore - deletedIds.length) {
      log(
        `  !! 警告：FTS 计数与删除数不一致（差 ${ftsBefore - deletedIds.length - ftsAfter}），需人工检查触发器`
      );
    }
  }
} finally {
  db.close();
  flushOut(); // 异常路径也落盘审计
}
