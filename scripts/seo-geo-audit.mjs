#!/usr/bin/env node
/**
 * SEO / GEO 巡检（只读，不修改站点数据）。
 *
 * 两种模式：
 *   node scripts/seo-geo-audit.mjs                       静态契约检查（默认，不需 DB / 服务）
 *   node scripts/seo-geo-audit.mjs --url http://host:port 追加 HTTP 探活（部署后验收用）
 *   node scripts/seo-geo-audit.mjs --out <file>          指定证据落盘路径
 *
 * 证据统一落盘 artifacts/seo-geo-audit-<时间戳>.json；任一 failed 检查即 exitCode=1。
 * 设计原则见 AGENTS.md 铁律 1「让最短路径 = 正确路径」：SEO/GEO 规则不能只靠文档记忆。
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);

function argOf(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
}

const BASE_URL = argOf("--url");
const OUT = argOf("--out");
const MODE = BASE_URL ? "self+http" : "self";

const checks = [];
const warnings = [];
function check(id, ok, detail) {
  checks.push({ id, ok: Boolean(ok), detail });
}
function warn(id, detail) {
  warnings.push({ id, detail });
}

async function source(rel) {
  try {
    return await readFile(path.join(ROOT, rel), "utf8");
  } catch {
    return "";
  }
}

function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

/* ---------------- 静态契约 ---------------- */
async function staticChecks() {
  const seo = await source("src/lib/seo-geo.ts");
  const robots = await source("src/app/robots.ts");
  const sitemap = await source("src/app/sitemap.xml/route.ts");
  const indexRoute = await source("src/app/sitemap-index.xml/route.ts");
  const pageRoute = await source("src/app/sitemap/posts/[page]/route.ts");
  const llms = await source("src/app/llms.txt/route.ts");
  const llmsFull = await source("src/app/llms-full.txt/route.ts");
  const layout = await source("src/app/layout.tsx");

  check(
    "source.single-config",
    seo.includes("export function buildRobots"),
    "seo-geo.ts 提供 buildRobots"
  );
  check("robots.single-source", robots.includes("buildRobots"), "robots.ts 从单一配置源生成");

  const aiAllowUas = [
    "GPTBot",
    "OAI-SearchBot",
    "ClaudeBot",
    "PerplexityBot",
    "Google-Extended",
    "Applebot-Extended",
  ];
  const missingAllow = aiAllowUas.filter((ua) => !seo.includes(`"${ua}"`));
  check(
    "robots.ai-search-allow",
    missingAllow.length === 0 && seo.includes("AI_SEARCH_CRAWLERS"),
    missingAllow.length
      ? `缺少 AI 搜索 UA：${missingAllow.join(", ")}`
      : `${aiAllowUas.length} 个引用型 AI 爬虫显式放行`
  );

  const aiBlockUas = ["CCBot", "Bytespider", "meta-externalagent"];
  const missingBlock = aiBlockUas.filter((ua) => !seo.includes(`"${ua}"`));
  check(
    "robots.ai-training-block",
    missingBlock.length === 0 && seo.includes('disallow: ["/"]'),
    missingBlock.length ? `缺少训练型 UA：${missingBlock.join(", ")}` : "训练型/批量抓取 UA 被拒绝"
  );

  check(
    "robots.affiliate-protected",
    seo.includes('"/go/"') && seo.includes('"/admin"'),
    "/go/ 联盟跳转与 /admin 后台保持屏蔽"
  );
  check(
    "robots.machine-readable-open",
    seo.includes('"/api/img"') && seo.includes('"/api/feed"'),
    "图片代理与机器可读 JSON 端点被 Allow 覆盖"
  );
  check(
    "robots.sitemap-index-declared",
    seo.includes("/sitemap-index.xml") && indexRoute.includes("buildSitemapIndex"),
    "robots.txt 声明 sitemap 索引且索引端点存在"
  );

  check(
    "sitemap.sharded",
    seo.includes("SITEMAP_MAX_EXTRA_PAGES") && pageRoute.includes("listPosts"),
    "主表 5000 条之外的历史详情页有分片承载"
  );
  check(
    "sitemap.lastmod-stable",
    sitemap.includes("isoDay") && !sitemap.includes('replace(" ", "T")'),
    "lastmod 用无时区日期，静态页不再每次请求都变"
  );
  check(
    "sitemap.xml-safe",
    seo.includes("xmlEscape") && seo.includes("\\u0000-\\u0008"),
    "XML 转义过滤非法控制字符"
  );

  check("layout.site-jsonld", layout.includes("siteJsonLd("), "根布局输出站点级结构化数据");
  check(
    "layout.jsonld-entity",
    seo.includes('"WebSite"') && seo.includes('"SearchAction"') && seo.includes('"Organization"'),
    "WebSite + SearchAction + Organization 实体图谱"
  );
  check(
    "layout.nonce",
    layout.includes("x-nonce") && layout.includes("nonce={nonce}") && seo.includes("jsonLdSafe"),
    "JSON-LD 带 nonce 且按 BUG经验录:197 转义 <"
  );
  check(
    "layout.verification",
    layout.includes("GOOGLE_SITE_VERIFICATION") && layout.includes("BAIDU_SITE_VERIFICATION"),
    "站长验证 meta 为配置驱动、未配置不输出"
  );

  check(
    "llms.entities",
    llms.includes("buildLlmsText") && seo.includes("## 最新线报") && seo.includes("## 引用规范"),
    "llms.txt 含可引用的实体化事实与引用规范"
  );
  check(
    "llms.full",
    llmsFull.includes("buildLlmsFullText") && seo.includes("llms-full.txt"),
    "llms-full.txt 扩展清单存在且被 llms.txt 链接"
  );
  check(
    "llms.md-safe",
    seo.includes("function mdSafe") && seo.includes("function plainSummary"),
    "采集标题与正文在写入 Markdown 前被净化"
  );

  const hardCodedImage = /https?:\/\/[a-z0-9.-]+\/[^\s"')]*\.(?:jpg|jpeg|png|webp|gif)/i.test(
    seo + layout
  );
  check("constraints.no-hardcoded-image-host", !hardCodedImage, "新增代码未写死外部图床 URL");
}

/* ---------------- HTTP 探活 ---------------- */
async function fetchText(pathname) {
  const res = await fetch(new URL(pathname, BASE_URL), {
    signal: AbortSignal.timeout(10000),
    headers: { "user-agent": "xianbaoju-seo-audit/1.0" },
  });
  return {
    status: res.status,
    contentType: res.headers.get("content-type") || "",
    body: await res.text(),
  };
}

async function httpChecks() {
  const targets = [
    [
      "/robots.txt",
      (r) =>
        r.status === 200 &&
        /Sitemap:/i.test(r.body) &&
        r.body.includes("GPTBot") &&
        r.body.includes("Disallow: /go/"),
      "robots 含 sitemap 声明 / AI UA / 联盟屏蔽",
    ],
    [
      "/sitemap.xml",
      (r) => r.status === 200 && r.body.startsWith("<?xml") && r.body.includes("/p/"),
      "主 sitemap 为合法 XML 且含详情页",
    ],
    [
      "/sitemap-index.xml",
      (r) => r.status === 200 && r.body.includes("<sitemapindex"),
      "sitemap 索引可访问",
    ],
    [
      "/llms.txt",
      (r) => r.status === 200 && r.body.includes("# 线报局") && r.body.includes("## 最新线报"),
      "llms.txt 含可引用线报",
    ],
    [
      "/llms-full.txt",
      (r) => r.status === 200 && r.body.includes("完整线报清单"),
      "llms-full.txt 可访问",
    ],
    [
      "/",
      (r) =>
        r.status === 200 && r.body.includes("application/ld+json") && r.body.includes("WebSite"),
      "首页输出站点级 JSON-LD",
    ],
  ];
  for (const [pathname, ok, detail] of targets) {
    try {
      const r = await fetchText(pathname);
      check(`http.${pathname}`, ok(r), `${detail}；status=${r.status} type=${r.contentType}`);
      if (/localhost:3000|127\.0\.0\.1:3000/.test(r.body)) {
        warn(
          `http.${pathname}`,
          "响应含 localhost / 回环绝对地址：上线前必须配 NEXT_PUBLIC_SITE_URL"
        );
      }
    } catch (err) {
      check(`http.${pathname}`, false, `请求失败：${String(err?.message || err)}`);
    }
  }
}

await staticChecks();
if (BASE_URL) await httpChecks();

const passed = checks.filter((c) => c.ok).length;
const failed = checks.filter((c) => !c.ok).length;
const exitCode = failed ? 1 : 0;
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
const outPath = OUT || path.join(ROOT, "artifacts", `seo-geo-audit-${stamp}.json`);
const evidence = {
  generatedAt: new Date().toISOString(),
  os: `${process.platform}-${process.arch}`,
  node: process.version,
  mode: MODE,
  baseUrl: BASE_URL || null,
  gitCommit: gitHead(),
  passed,
  failed,
  warnings,
  checks,
  exitCode,
};

await mkdir(path.dirname(outPath), { recursive: true });
await writeFile(outPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");

for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.id}  ${c.detail}`);
for (const w of warnings) console.log(`WARN  ${w.id}  ${w.detail}`);
console.log(
  `\n${MODE} | passed=${passed} failed=${failed} warnings=${warnings.length} | evidence=${outPath}`
);
process.exitCode = exitCode;
