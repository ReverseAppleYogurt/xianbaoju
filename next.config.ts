import type { NextConfig } from "next";
import { IMAGE_REMOTE_PATTERNS } from "./src/lib/image-hosts";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "X-DNS-Prefetch-Control", value: "on" },
  // 只对 https 生效，http 下浏览器忽略；未加 preload 是因为它要求域名永久 https 且提交白名单
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  // 隔离 window 引用，降低被 iframe/被打开页反向操作的风险
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  // 禁止其他站点以 no-cors 方式复用本站资源；图片已统一走同源代理，不受影响
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  { key: "X-Permitted-Cross-Domain-Policies", value: "none" },
  // 申请高熵 UA-CH（设备型号 / 平台版本）：浏览器记住本站声明后，在 HTTPS 的后续同源
  // 请求里带 sec-ch-ua-model / sec-ch-ua-platform-version，用于补齐 UA 解析的天然限制
  // （安卓冻结 UA 的型号、Windows 10/11 区分）。纯 HTTP 下浏览器不发这些头，无副作用。
  { key: "Accept-CH", value: "Sec-CH-UA-Model, Sec-CH-UA-Platform-Version" },
];

const nextConfig: NextConfig = {
  // 刻意不设 distDir 做 build/dev 隔离：standalone 产物路径固定是 .next/standalone
  // 与 .next/static，Dockerfile:36-37 的 COPY、.dockerignore:4、eslint.config.mjs:7、
  // scripts/e2e-server.mjs:22 的 BUILD_ID 探测、tsconfig.json:30-31 与 next-env.d.ts:3-4
  // 的类型引用都硬编码了 .next；改用 NEXT_DIST_DIR 会让这些路径静默失配（Docker COPY
  // 失败、E2E 误判无构建而退回 dev）。所以 build 与 dev 仍共用 .next：跑 build/smoke/
  // contract 前必须先停掉 dev（见 npm run dev:safe 干净启动 / dev:watch 守护），不要并行。
  output: "standalone",
  poweredByHeader: false,
  // better-sqlite3 是原生模块（.node 二进制），必须当外部依赖交给 Node 运行时加载，
  // 让 bundler 打包会报 "Cannot find module better_sqlite3.node"
  // ip2region 依赖 node:fs 读 11MB xdb，同样交给 Node 运行时；xdb 由 Dockerfile 显式 COPY。
  serverExternalPackages: ["better-sqlite3", "ip2region"],
  // 说明：Next 16 生产模式的内置 gzip 是生效的（curl 实测首页 162KB → 25.7KB，6.3:1）。
  // 曾误判为「已移除」是因为 Invoke-WebRequest 会自动解压并剥离 Content-Encoding 头，
  // 只有 `curl -D -` 才能看到真实响应头。反代层可再加 brotli（比 gzip 小 15-20%），非必需。
  // 关闭开发态悬浮指示器：它的定位逻辑在 IDE 内嵌 WebView 里会抛
  // "Cannot read properties of null (reading 'getBoundingClientRect')"
  devIndicators: false,
  // Next 16 默认按 Origin 拦 dev 资源：用 localhost 打开、HMR 却连 127.0.0.1 时
  // 会被判成跨源（dev.err.log "Blocked cross-origin request to /_next/hmr"），
  // 浏览器控制台刷 WebSocket 握手失败并让 dev overlay 挂出「1 Issue」。
  // 这里把本机常用的两个回环主机名都放行，仅 dev 生效，不影响生产 CSP / 构建。
  allowedDevOrigins: ["localhost", "127.0.0.1"],
  images: {
    // optimizer 是由服务器代取图片 URL 的：hostname 一旦写成通配（"**"），
    // 本站就变成任意 URL 的 SSRF 代理，所以这里只能是白名单。
    // 名单来源：data/zhxb.db 里 posts.image 与正文 HTML 实际出现的图片主机。
    // 新增采集源若带新的图床域名，optimizer 会返回 400（表现为破图），需在此追加。
    remotePatterns: IMAGE_REMOTE_PATTERNS,
  },
  // Next 16 对 `[id].md` 这类「段名带后缀」的动态段不会按预期传 params，
  // 机器副本统一 rewrite 到普通动态段，避免 /p/123.md 落到详情页的软 404 HTML。
  async rewrites() {
    return {
      beforeFiles: [
        { source: "/p/:id(\\d+)\\.md", destination: "/api/post-md/:id" },
        { source: "/p/:id(\\d+)\\.facts\\.json", destination: "/api/post-facts/:id" },
      ],
    };
  },
  async headers() {
    return [
      { source: "/(.*)", headers: securityHeaders },
      // 只在生产环境给静态资源长缓存：开发模式下会破坏 Next 的 HMR，官方会告警
      ...(process.env.NODE_ENV === "production"
        ? [
            {
              source: "/_next/static/:path*",
              headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
            },
          ]
        : []),
    ];
  },
};

export default nextConfig;
