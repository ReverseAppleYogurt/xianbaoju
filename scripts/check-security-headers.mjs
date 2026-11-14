#!/usr/bin/env node
/**
 * 生产安全响应头自检（部署后跑，不依赖 CI）。
 *
 * 用法：node scripts/check-security-headers.mjs https://your-domain
 * 默认检查 http://127.0.0.1:3000（本机 next start）。
 * 失败退出码 1，便于接 cron / 监控。
 */
const base = (process.argv[2] || process.env.CHECK_BASE_URL || "http://127.0.0.1:3000").replace(
  /\/$/,
  ""
);

let res;
try {
  res = await fetch(base, { redirect: "manual" });
} catch (err) {
  console.error(JSON.stringify({ base, ok: false, error: String(err) }));
  process.exit(1);
}

const h = res.headers;
if (res.status >= 300 && res.status < 400) {
  console.error(
    JSON.stringify(
      {
        base,
        status: res.status,
        redirectedTo: h.get("location"),
        ok: false,
        error: "被 3xx 重定向：请直接对最终 https 地址重跑",
      },
      null,
      2
    )
  );
  process.exit(2);
}

// CSP_REPORT_ONLY=1 时头名会变；两种都读，避免误报成「没有 CSP」
const csp = h.get("content-security-policy") ?? h.get("content-security-policy-report-only") ?? "";
const checks = [
  ["status", res.status === 200],
  ["csp-enabled", h.get("x-csp-disabled") === null],
  ["csp-nonce", /script-src[^;]*'nonce-[^']+'/.test(csp) && /'strict-dynamic'/.test(csp)],
  // 生产固定 CSP_TRUSTED_TYPES=off（见 check-prod-config.mjs），这里要求「不得下发 TT 指令」。
  // Trusted Types 与 Next 16 chunk 加载器不兼容，开启会导致软导航整页崩（BUG经验录 18）。
  ["trusted-types-off", !/require-trusted-types-for/i.test(csp)],
  ["style-src-elem", /style-src-elem 'self'/.test(csp)],
  ["hsts", /max-age=\d+/.test(h.get("strict-transport-security") ?? "")],
  ["nosniff", h.get("x-content-type-options") === "nosniff"],
  ["referrer", /strict-origin-when-cross-origin/.test(h.get("referrer-policy") ?? "")],
  ["permissions", /camera=\(\)/.test(h.get("permissions-policy") ?? "")],
  ["corp", h.get("cross-origin-resource-policy") === "same-origin"],
  ["reporting", /csp-endpoint/.test(h.get("reporting-endpoints") ?? "")],
];

const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
console.log(JSON.stringify({ base, status: res.status, ok: failed.length === 0, failed }, null, 2));
process.exit(failed.length === 0 ? 0 : 1);
