#!/usr/bin/env node
/**
 * 用户数据导出（U3）：默认 dry-run，`--apply` 才写文件与审计。
 *
 *   node scripts/export-user-data.mjs --user-id=42
 *   node scripts/export-user-data.mjs --email=user@example.com --apply --out=artifacts/user-42.json
 *
 * 不导出 password_hash、login_codes.code、captchas.code；文件权限 0600。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const JSON_OUT = argv.includes("--json");
const INCLUDE_SUB = argv.includes("--include-email-subscription");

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

const dbPath = path.resolve(root, arg("--db") || process.env.DB_PATH || "data/zhxb.db");
if (!fs.existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}`);
  process.exit(1);
}

const db = new Database(dbPath, { readonly: !APPLY, fileMustExist: true });
db.pragma("busy_timeout = 10000");
const now = new Date().toISOString();
const requestId = crypto.randomUUID();
let writtenPath = "";

try {
  const user = userIdRaw
    ? db
        .prepare("SELECT id,email,nickname,role,created_at FROM users WHERE id=?")
        .get(Number(userIdRaw))
    : db
        .prepare("SELECT id,email,nickname,role,created_at FROM users WHERE email=?")
        .get(String(emailRaw).trim().toLowerCase());
  if (!user) {
    console.error("用户不存在");
    process.exitCode = 3;
  } else {
    const uid = Number(user.id);
    const q = (sql, params = []) => db.prepare(sql).all(...params);
    const payload = {
      schemaVersion: 1,
      generatedAt: now,
      requestId,
      user,
      favorites: q(
        `SELECT p.id AS postId,p.title AS postTitle,'/p/'||p.id AS postUrl,f.created_at AS createdAt
           FROM favorites f JOIN posts p ON p.id=f.post_id WHERE f.user_id=? ORDER BY f.created_at DESC`,
        [uid]
      ),
      readMarks: q(
        `SELECT p.id AS postId,p.title AS postTitle,'/p/'||p.id AS postUrl,r.created_at AS createdAt
           FROM read_marks r JOIN posts p ON p.id=r.post_id WHERE r.user_id=? ORDER BY r.created_at DESC`,
        [uid]
      ),
      pushRules: q(`SELECT * FROM push_rules WHERE user_id=? ORDER BY id`, [uid]),
      pushSubscriptions: q(
        `SELECT endpoint,p256dh,auth,created_at FROM push_subscriptions WHERE user_id=? ORDER BY created_at DESC`,
        [uid]
      ),
      pushChannels: q(
        `SELECT id,name,type,config,enabled,created_at FROM push_channels WHERE user_id=? AND user_id>0 ORDER BY id`,
        [uid]
      ),
      loginCodeMetadata: q(
        `SELECT id,expires_at,used,created_at FROM login_codes WHERE email=? ORDER BY id DESC`,
        [user.email]
      ),
      emailSubscription: q(
        `SELECT email,created_at,confirmed_at,unsubscribed_at${INCLUDE_SUB ? ",token" : ""}
           FROM email_subscribers WHERE email=? LIMIT 1`,
        [user.email]
      )[0] ?? { present: false, email: user.email },
      excluded: [
        "password_hash",
        "login_codes.code",
        "captchas.code",
        "stat_events",
        "anonymous comments/feedback",
      ],
    };
    const counts = Object.fromEntries(
      [
        "favorites",
        "readMarks",
        "pushRules",
        "pushSubscriptions",
        "pushChannels",
        "loginCodeMetadata",
      ].map((key) => [key, payload[key].length])
    );

    if (APPLY) {
      const target = path.resolve(
        root,
        arg("--out") || `artifacts/user-export-${uid}-${Date.now()}.json`
      );
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmp, target);
      fs.chmodSync(target, 0o600);
      writtenPath = target;

      db.prepare(
        `INSERT INTO user_ops_log
           (user_id,email_hmac,operation,actor,channel,mode,status,request_id,detail,export_path,created_at)
         VALUES (?,?,'export','cli','cli','apply','success',?,?,?,?)`
      ).run(
        uid,
        hmacEmail(user.email),
        requestId,
        JSON.stringify({
          tables: counts,
          includeEmailSubscription: INCLUDE_SUB,
          bytes: fs.statSync(target).size,
        }),
        target,
        now
      );
    }

    const result = {
      mode: APPLY ? "apply" : "dry-run",
      userId: uid,
      emailHmac: hmacEmail(user.email),
      requestId,
      counts,
      writtenPath,
      auditKeyConfigured: hmacEmail(user.email) !== "",
    };
    if (JSON_OUT) console.log(JSON.stringify(result));
    else
      console.log(
        `[user:export] ${result.mode} uid=${uid} ${JSON.stringify(counts)}${writtenPath ? ` -> ${writtenPath}` : ""}`
      );
  }
} finally {
  db.close();
}
