#!/usr/bin/env node
/**
 * 轮换 deploy/.env.production 里的应用密钥（不碰 VAPID：重生成会让现有推送订阅失效）。
 *
 * - 只改 ADMIN_PASSWORD / ADMIN_SECRET / USER_SECRET / WORKER_TOKEN；
 * - 原文件先备份到 artifacts/（600），便于回滚；
 * - 不打印任何密钥值，只输出被替换的字段名；
 * - 需要显式 --apply 才写回，默认 dry-run。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const target = path.join(root, "deploy", ".env.production");
const apply = process.argv.includes("--apply");
const FIELDS = ["ADMIN_PASSWORD", "ADMIN_SECRET", "USER_SECRET", "WORKER_TOKEN"];

if (!fs.existsSync(target)) {
  console.error(`[rotate] 找不到 ${target}`);
  process.exit(1);
}

const original = fs.readFileSync(target, "utf8");
const generated = new Map(
  FIELDS.map((field) => [field, crypto.randomBytes(24).toString("base64url")])
);

// 保留原换行风格：CRLF 文件不能静默转 LF，否则整文件 diff 被污染
const crlf = (original.match(/\r\n/g) ?? []).length;
const lfOnly = (original.match(/(?<!\r)\n/g) ?? []).length;
const eol = crlf > 0 && crlf >= lfOnly ? "\r\n" : "\n";

const hits = new Set();
const next = original
  .split(/\r?\n/)
  .map((line) => {
    const match = /^([A-Z0-9_]+)=/.exec(line);
    if (!match || !generated.has(match[1])) return line;
    hits.add(match[1]);
    return `${match[1]}=${generated.get(match[1])}`;
  })
  .join(eol);

// fail-closed：四个字段必须全部命中，否则既不写回也不报 applied=true
const missing = FIELDS.filter((field) => !hits.has(field));
if (missing.length > 0) {
  console.error(`[rotate] 缺少目标字段，拒绝写入: ${missing.join(", ")}`);
  process.exit(1);
}

if (!apply) {
  console.log(JSON.stringify({ dryRun: true, fields: FIELDS }));
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(root, "artifacts");
fs.mkdirSync(backupDir, { recursive: true });
const backup = path.join(backupDir, `env-production-backup-${stamp}.bak`);
fs.writeFileSync(backup, original, { mode: 0o600 });
try {
  fs.chmodSync(backup, 0o600);
} catch {
  /* Windows 忽略 */
}

const tmp = `${target}.rotate-${process.pid}`;
try {
  fs.writeFileSync(tmp, next, { mode: 0o600 });
  fs.renameSync(tmp, target);
} finally {
  fs.rmSync(tmp, { force: true });
}

console.log(JSON.stringify({ applied: true, fields: FIELDS, backup }));
