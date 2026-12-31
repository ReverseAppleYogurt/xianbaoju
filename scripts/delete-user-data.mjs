#!/usr/bin/env node
/**
 * 用户数据删除（U3）：默认 dry-run，`--apply --confirm-email=...` 才写库。
 *
 *   node scripts/delete-user-data.mjs --user-id=42
 *   node scripts/delete-user-data.mjs --user-id=42 --confirm-email=user@example.com --apply
 *
 * apply 顺序：在线备份 → 单事务删除 + 审计 → 验证无残留。不碰匿名评论/反馈/统计明细。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

// 删号前的整库回滚备份（含全量用户邮箱/密码哈希）必须从创建起就是 0600：
// better-sqlite3 的 online backup 先按进程 umask（默认 022）建出 0644 目标，
// 备份完成才 chmod 0600，这个窗口里同机低权用户可读。
// 在创建任何文件前把 umask 收到 077，apply 分支里的 chmodSync 仍保留作兜底。
process.umask(0o077);

const root = process.cwd();
const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const JSON_OUT = argv.includes("--json");
const INCLUDE_SUB = argv.includes("--include-email-subscription");
const DISABLED = process.env.USER_DATA_OP_ENABLED === "0";

function arg(name) {
  const hit = argv.find((a) => a === name || a.startsWith(`${name}=`));
  if (!hit) return undefined;
  if (hit.startsWith(`${name}=`)) return hit.slice(name.length + 1) || undefined;
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
}

function hmacEmail(email) {
  const secret =
    process.env.USER_DATA_AUDIT_SECRET?.trim() ||
    process.env.USER_SECRET?.trim() ||
    process.env.ADMIN_SECRET?.trim();
  if (!secret || !email) return "";
  return crypto
    .createHmac("sha256", secret)
    .update(String(email).trim().toLowerCase())
    .digest("hex")
    .slice(0, 64);
}

const userIdRaw = arg("--user-id");
const emailRaw = arg("--email");
if (Boolean(userIdRaw) === Boolean(emailRaw)) {
  console.error("必须且只能提供 --user-id 或 --email 其中一个");
  process.exit(2);
}
if (APPLY && DISABLED) {
  console.error("USER_DATA_OP_ENABLED=0，apply 已被急停；dry-run 仍可用");
  process.exit(3);
}

const dbPath = path.resolve(root, arg("--db") || process.env.DB_PATH || "data/zhxb.db");
if (!fs.existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}`);
  process.exit(1);
}

const db = new Database(dbPath, { readonly: !APPLY, fileMustExist: true });
db.pragma("busy_timeout = 10000");
const requestId = crypto.randomUUID();
let backupPath = "";

try {
  const user = userIdRaw
    ? db.prepare("SELECT id,email FROM users WHERE id=?").get(Number(userIdRaw))
    : db
        .prepare("SELECT id,email FROM users WHERE email=?")
        .get(String(emailRaw).trim().toLowerCase());
  if (!user) {
    console.error("用户不存在");
    process.exitCode = 4;
  } else {
    const uid = Number(user.id);
    const confirm = String(arg("--confirm-email") ?? "")
      .trim()
      .toLowerCase();
    if (APPLY && confirm !== String(user.email).trim().toLowerCase()) {
      console.error("--confirm-email 必须与库中邮箱一致");
      process.exitCode = 5;
    } else {
      const plan = {
        favorites: db.prepare("SELECT COUNT(*) AS c FROM favorites WHERE user_id=?").get(uid).c,
        readMarks: db.prepare("SELECT COUNT(*) AS c FROM read_marks WHERE user_id=?").get(uid).c,
        pushRules: db.prepare("SELECT COUNT(*) AS c FROM push_rules WHERE user_id=?").get(uid).c,
        pushSubscriptions: db
          .prepare("SELECT COUNT(*) AS c FROM push_subscriptions WHERE user_id=?")
          .get(uid).c,
        pushChannels: db
          .prepare("SELECT COUNT(*) AS c FROM push_channels WHERE user_id=? AND user_id>0")
          .get(uid).c,
        loginCodes: db
          .prepare("SELECT COUNT(*) AS c FROM login_codes WHERE email=?")
          .get(user.email).c,
        oauthBindings: db.prepare("SELECT COUNT(*) AS c FROM user_oauth WHERE user_id=?").get(uid)
          .c,
        emailSubscribers: INCLUDE_SUB
          ? db.prepare("SELECT COUNT(*) AS c FROM email_subscribers WHERE email=?").get(user.email)
              .c
          : 0,
      };

      if (APPLY) {
        const backupDir = path.resolve(
          root,
          arg("--backup-dir") || process.env.BACKUP_DIR || "data/backups"
        );
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        // 目录 700：防 umask 之外的路径（Windows/特殊环境）建出 0755，chmod 在 Windows 下是近似 no-op
        fs.chmodSync(backupDir, 0o700);
        backupPath = path.join(backupDir, `zhxb-user-delete-${uid}-${Date.now()}.db`);
        const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
        try {
          await reader.backup(backupPath);
        } finally {
          reader.close();
        }
        fs.chmodSync(backupPath, 0o600);

        const counts = db.transaction(() => {
          const del = (sql, params) => db.prepare(sql).run(...params).changes;
          const result = {};
          result.favorites = del("DELETE FROM favorites WHERE user_id=?", [uid]);
          result.readMarks = del("DELETE FROM read_marks WHERE user_id=?", [uid]);
          result.pushRules = del("DELETE FROM push_rules WHERE user_id=?", [uid]);
          result.pushSubscriptions = del("DELETE FROM push_subscriptions WHERE user_id=?", [uid]);
          const channelIds = db
            .prepare("SELECT id FROM push_channels WHERE user_id=? AND user_id>0")
            .all(uid)
            .map((r) => Number(r.id));
          result.pushLogs = 0;
          for (let i = 0; i < channelIds.length; i += 400) {
            const chunk = channelIds.slice(i, i + 400);
            result.pushLogs += del(
              `DELETE FROM push_logs WHERE channel_id IN (${chunk.map(() => "?").join(",")})`,
              chunk
            );
          }
          result.pushChannels = del("DELETE FROM push_channels WHERE user_id=? AND user_id>0", [
            uid,
          ]);
          result.loginCodes = del("DELETE FROM login_codes WHERE email=?", [user.email]);
          result.emailSubscribers = INCLUDE_SUB
            ? del("DELETE FROM email_subscribers WHERE email=?", [user.email])
            : 0;
          result.oauthBindings = del("DELETE FROM user_oauth WHERE user_id=?", [uid]);
          result.users = del("DELETE FROM users WHERE id=? AND email=?", [uid, user.email]);
          if (result.users !== 1) throw new Error("USER_DELETE_CONFLICT");
          db.prepare(
            `INSERT INTO user_ops_log
               (user_id,email_hmac,operation,actor,channel,mode,status,request_id,detail,backup_path,created_at)
             VALUES (?,?,'delete','cli','cli','apply','success',?,?,?,?)`
          ).run(
            uid,
            hmacEmail(user.email),
            requestId,
            JSON.stringify({ tables: result, includeEmailSubscription: INCLUDE_SUB, plan }),
            backupPath,
            new Date().toISOString()
          );
          return result;
        })();

        const remaining = db
          .prepare("SELECT COUNT(*) AS c FROM users WHERE id=? AND email=?")
          .get(uid, user.email).c;
        if (remaining !== 0) throw new Error("DELETE_VERIFY_FAILED");
        plan.applied = counts;
      }

      const result = {
        mode: APPLY ? "apply" : "dry-run",
        userId: uid,
        requestId,
        plan,
        backupPath,
        auditKeyConfigured: hmacEmail(user.email) !== "",
      };
      if (JSON_OUT) console.log(JSON.stringify(result));
      else console.log(`[user:delete] ${result.mode} uid=${uid} ${JSON.stringify(plan)}`);
    }
  }
} finally {
  db.close();
}
