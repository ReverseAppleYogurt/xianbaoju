#!/usr/bin/env node
/**
 * 把 git bundle 上传到对象存储（预签名 PUT URL），零第三方依赖。
 *
 *   node scripts/push-git-bundle.mjs --url="https://..." --file=artifacts/git-backup-xxx.bundle
 *   node scripts/push-git-bundle.mjs --url="..." --file=... --upload
 *
 * 默认 dry-run：只打印文件大小 / SHA256 / 脱敏目标，不发请求。
 * `--upload` 才真正 PUT。预签名 URL 视为一次性凭据，日志里只保留协议+主机+路径。
 */
import fs from "node:fs";
import crypto from "node:crypto";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const url = arg("url", "");
const file = arg("file", "");
const upload = process.argv.includes("--upload");

if (!url) {
  console.error(
    "usage: node scripts/push-git-bundle.mjs --url=<presigned PUT url> --file=<bundle> [--upload]"
  );
  process.exit(2);
}
if (!file || !fs.existsSync(file)) {
  console.error(`bundle not found: ${file}`);
  process.exit(2);
}

const buf = fs.readFileSync(file);
const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
let target = url;
try {
  const u = new URL(url);
  target = `${u.protocol}//${u.host}${u.pathname}`;
} catch {
  target = "(invalid url)";
}
const info = { file, bytes: buf.length, sha256, target, upload };
if (!upload) {
  console.log(JSON.stringify({ ...info, dryRun: true }, null, 2));
  process.exit(0);
}

const res = await fetch(url, {
  method: "PUT",
  body: buf,
  headers: { "content-type": "application/octet-stream" },
});
console.log(
  JSON.stringify(
    { ...info, dryRun: false, status: res.status, etag: res.headers.get("etag") },
    null,
    2
  )
);
process.exit(res.ok ? 0 : 1);
