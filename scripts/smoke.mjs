#!/usr/bin/env node
/**
 * 生产构建冒烟测试：起一个独立端口的 next start，逐个打关键路由。
 *   node scripts/smoke.mjs           # 需先 npm run build
 *   node scripts/smoke.mjs --port=3100
 *
 * 使用独立 DB_PATH（复制一份当前库），不影响开发/线上数据。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const i = hit.indexOf("=");
  return i === -1 ? "true" : hit.slice(i + 1);
};

const PORT = Number(arg("port", "3100"));
const BASE = `http://127.0.0.1:${PORT}`;
const ROUTES = [
  ["/", 200],
  ["/p/1", 200],
  ["/c/yaya", 200],
  ["/rank/1h", 200],
  ["/deal-rank", 200],
  ["/api/deal-rank", 200],
  ["/low-price", 200],
  ["/api/low-price", 200],
  ["/search?q=%E7%BA%B8%E5%B7%BE", 200],
  ["/nav", 200],
  ["/push", 200],
  ["/subscribe", 200],
  ["/about", 200],
  ["/about/group", 200],
  ["/huodong", 200],
  ["/about/privacy", 200],
  ["/about/terms", 200],
  ["/sitemap.xml", 200],
  ["/sitemap-index.xml", 200],
  ["/sitemap/posts/1", 200],
  ["/rss.xml", 200],
  ["/llms.txt", 200],
  ["/llms-full.txt", 200],
  ["/manifest.webmanifest", 200],
  ["/opengraph-image", 200],
  ["/robots.txt", 200],
  ["/api/health", 200],
  ["/api/feed?since=0", 200],
  ["/api/rank?window=3h", 200],
  ["/api/suggest?q=jd", 200],
  ["/favicon.ico", 308],
  ["/admin", 307],
  ["/admin/login", 200],
  ["/reset-password", 200],
  ["/nope", 404],
  ["/c/__missing__", 404],
];

const SHARE_PLATFORMS = ["wechat", "weibo", "qq", "xiaohongshu", "douyin"];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xianbaoju-smoke-"));
const cleanup = () => fs.rmSync(tmpDir, { recursive: true, force: true });
const dbPath = path.join(tmpDir, "smoke.db");
const srcDb = path.join(process.cwd(), "data", "zhxb.db");
if (fs.existsSync(srcDb)) fs.copyFileSync(srcDb, dbPath);

/** 临时库里真实的已发布帖子 id；没有就返回 0。 */
function publishedPostId() {
  if (!fs.existsSync(dbPath)) return 0;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare("SELECT id FROM posts WHERE status='published' ORDER BY id DESC LIMIT 1")
      .get();
    return row ? Number(row.id) : 0;
  } finally {
    db.close();
  }
}

// 本地主库 posts=0 时，复制过来的旧库带 demo_purged 标记，SEED_DEMO=1 不会重新种数据。
// 删掉临时库，让 next start 以全新 DB_PATH 启动并种出演示帖；断言仍为 /p/<id> 200。
if (!publishedPostId()) {
  console.log("smoke fixture: copied DB has no published post; use fresh SEED_DEMO DB");
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${dbPath}${suffix}`, { force: true });
}

const env = {
  ...process.env,
  NODE_ENV: "production",
  PORT: String(PORT),
  DB_PATH: dbPath,
  DISABLE_SCHEDULER: "1",
  // 全新库默认不种演示数据；CI 里没有现成库，冒烟要打 /p/1，必须显式种上
  SEED_DEMO: "1",
  NEXT_TELEMETRY_DISABLED: "1",
};

// 直接用 node 跑 next 的 bin：Windows 上 node_modules/.bin/next 是 sh 脚本，spawn 会 ENOENT
const NEXT_BIN = path.join("node_modules", "next", "dist", "bin", "next");
const server = spawn(process.execPath, [NEXT_BIN, "start", "-p", String(PORT)], {
  env,
  stdio: "ignore",
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ready = false;
for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      ready = true;
      break;
    }
  } catch {
    /* 还没起来 */
  }
  await sleep(500);
}

if (!ready) {
  console.error("✗ 服务未就绪");
  server.kill("SIGKILL");
  cleanup();
  process.exit(1);
}

// 新库由 next start 在启动时种数据，这里按真实 published id 打详情路由，不硬编码 1。
let postId = 0;
for (let i = 0; i < 40 && !postId; i++) {
  postId = publishedPostId();
  if (!postId) await sleep(250);
}
if (!postId) {
  console.error("✗ 冒烟库没有已发布帖子，无法验证 /p/<id> 200");
  server.kill("SIGKILL");
  cleanup();
  process.exit(1);
}
const postRoute = ROUTES.find(([route]) => route === "/p/1");
if (postRoute) postRoute[0] = `/p/${postId}`;
console.log(`smoke fixture: /p/1 -> /p/${postId} (published post)`);

let failed = 0;
for (const [route, expected] of ROUTES) {
  try {
    const res = await fetch(`${BASE}${route}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: { "user-agent": "xianbaoju-smoke/1.0" },
    });
    const ok = res.status === expected;
    if (!ok) failed++;
    console.log(`${ok ? "✓" : "✗"} ${route}  ${res.status}${ok ? "" : ` (期望 ${expected})`}`);
    if (route === "/c/__missing__") {
      const robots = res.headers.get("x-robots-tag");
      const headerOk = robots === "noindex, nofollow";
      if (!headerOk) {
        failed++;
        console.log(`✗ ${route}  x-robots-tag=${robots ?? "(missing)"} (期望 noindex, nofollow)`);
      } else {
        console.log(`✓ ${route}  x-robots-tag: noindex, nofollow`);
      }
    }
    // 2026-12-27 流量提升：站点 OG 位图、robots 抓取预算与 sitemap 发现入口
    if (route === "/opengraph-image") {
      const typeOk = (res.headers.get("content-type") ?? "").includes("image/png");
      if (!typeOk) {
        failed++;
        console.log(
          `✗ ${route}  content-type=${res.headers.get("content-type") ?? "(missing)"} (期望 image/png)`
        );
      } else {
        console.log("✓ /opengraph-image  content-type: image/png");
      }
    }
    if (route === "/robots.txt") {
      const body = await res.text();
      if (!body.includes("Disallow: /feedback")) {
        failed++;
        console.log("✗ /robots.txt  缺少 Disallow: /feedback");
      } else {
        console.log("✓ /robots.txt  Disallow: /feedback");
      }
    }
    if (route === "/sitemap.xml") {
      const body = await res.text();
      for (const token of ["/deal-rank", "/low-price", "/?category=food"]) {
        if (!body.includes(token)) {
          failed++;
          console.log(`✗ /sitemap.xml  缺少发现入口 ${token}`);
        } else {
          console.log(`✓ /sitemap.xml  发现入口: ${token}`);
        }
      }
    }
    // 首页与详情页复用同一份响应文本，断言 5 平台分享栏与首页群二维码（不额外发请求、不依赖真实 DB 内容）
    if (route === "/" || route.startsWith("/p/")) {
      const html = await res.text();
      const shareHits = [
        ...html.matchAll(/data-share="(wechat|weibo|qq|xiaohongshu|douyin)"/g),
      ].map((m) => m[1]);
      const sharePlatforms = new Set(shareHits);
      const shareOk =
        shareHits.length === SHARE_PLATFORMS.length &&
        SHARE_PLATFORMS.every((p) => sharePlatforms.has(p));
      if (!shareOk) {
        failed++;
        console.log(
          `✗ ${route}  分享按钮: ${shareHits.length}/${SHARE_PLATFORMS.length} (平台: ${[...sharePlatforms].join(",") || "无"})`
        );
      } else {
        console.log(`✓ ${route}  分享按钮: 5/5`);
      }
      if (route === "/") {
        const qrOk = html.includes('alt="线报局 QQ 群加群二维码"');
        if (!qrOk) {
          failed++;
          console.log('✗ /  群二维码: 未渲染 (缺少 alt="线报局 QQ 群加群二维码")');
        } else {
          console.log("✓ /  群二维码: 已渲染");
        }
        const siteQrAltOk = html.includes('alt="扫码打开线报局首页"');
        if (!siteQrAltOk) {
          failed++;
          console.log('✗ /  首页二维码: 未渲染 (缺少 alt="扫码打开线报局首页")');
        } else {
          console.log("✓ /  首页二维码: 已渲染");
        }
        // 首页二维码是 data:image/svg+xml，站点 URL 编进 QR 矩阵，SVG 文本不含明文链接
        const svgDataUrls = [...html.matchAll(/data:image\/svg\+xml,([^"\s]+)/g)].map((m) => m[1]);
        let siteQrSvgOk = false;
        for (const raw of svgDataUrls) {
          try {
            const svg = decodeURIComponent(raw);
            if (
              svg.startsWith("<svg ") &&
              svg.includes('aria-label="扫码打开线报局首页"') &&
              svg.includes("<path ")
            ) {
              siteQrSvgOk = true;
              break;
            }
          } catch {
            /* 忽略非法编码 */
          }
        }
        if (svgDataUrls.length === 0 || !siteQrSvgOk) {
          failed++;
          console.log(
            '✗ /  首页二维码 SVG: 未渲染 (缺少含 aria-label="扫码打开线报局首页" 与 <path> 的 SVG data URL)'
          );
        } else {
          console.log("✓ /  首页二维码 SVG: 已渲染");
        }
        const siteQrLinkOk = html.includes('<a href="https://xianbaoju.com/"');
        if (!siteQrLinkOk) {
          failed++;
          console.log('✗ /  首页二维码直达链接: 未渲染 (缺少 <a href="https://xianbaoju.com/")');
        } else {
          console.log("✓ /  首页二维码直达链接: https://xianbaoju.com/");
        }
        const rankIdx = html.indexOf('aria-label="热门排行"');
        const shareIdx = html.indexOf('aria-label="分享本站"');
        if (rankIdx === -1 || shareIdx === -1 || rankIdx >= shareIdx) {
          failed++;
          console.log(`✗ /  右栏顺序: 热门排行(${rankIdx}) 应在 分享本站(${shareIdx}) 之前`);
        } else {
          console.log("✓ /  右栏顺序: 热门排行 → 分享本站");
        }
      }
      if (route.startsWith("/p/")) {
        for (const token of [
          'data-post-share="system"',
          'data-post-share="qr-toggle"',
          'aria-expanded="false"',
        ]) {
          if (!html.includes(token)) {
            failed++;
            console.log(`✗ ${route}  便捷分享: 未渲染 (缺少 ${token})`);
          } else {
            console.log(`✓ ${route}  便捷分享: ${token}`);
          }
        }
        if (shareHits.length !== SHARE_PLATFORMS.length) {
          failed++;
          console.log(`✗ ${route}  data-share 数量: ${shareHits.length} (期望 5)`);
        } else {
          console.log(`✓ ${route}  data-share 数量: 5/5`);
        }
      }
    }
  } catch (err) {
    failed++;
    console.log(`✗ ${route}  ${err.message}`);
  }
}

// server.killed 在发信号瞬间即为 true，不能用来判断进程是否真的退出
if (server.exitCode === null && server.signalCode === null) {
  server.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => server.once("exit", resolve)), sleep(1500)]);
  if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
}
cleanup();

console.log(failed === 0 ? "\n✓ 冒烟通过" : `\n✗ ${failed} 条失败`);
process.exit(failed === 0 ? 0 : 1);
