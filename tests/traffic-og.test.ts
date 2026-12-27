import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const read = (...parts: string[]) => fs.readFileSync(path.join(process.cwd(), ...parts), "utf8");

const ogImage = read("src", "app", "opengraph-image.tsx");
const layout = read("src", "app", "layout.tsx");
const detail = read("src", "app", "(site)", "p", "[id]", "page.tsx");

test("站点默认分享图是 next/og 生成的 1200×630 PNG 位图，不依赖外部资源", () => {
  assert.match(ogImage, /import\s+\{\s*ImageResponse\s*\}\s+from\s+"next\/og"/);
  assert.match(ogImage, /export\s+const\s+size\s*=\s*\{\s*width:\s*1200,\s*height:\s*630\s*\}/);
  assert.match(ogImage, /export\s+const\s+contentType\s*=\s*"image\/png"/);
  assert.match(ogImage, /new\s+ImageResponse\(/);
  assert.ok(ogImage.includes("线报局"), "分享图必须含站点名");
  assert.ok(ogImage.includes("实时线报 · 好价羊毛一网打尽"), "分享图必须含站点标语");
  assert.doesNotMatch(ogImage, /\bfetch\s*\(/, "不得请求外部字体/图片资源");
  assert.doesNotMatch(ogImage, /https?:\/\//, "不得引用外链资源");
});

test("根布局默认 OG 回落到位图端点，且 openGraph/twitter 写全尺寸与 alt", () => {
  assert.match(layout, /\^https:\\\/\\\//, "保留 https 自定义分享图覆盖");
  assert.match(layout, /\$\{normalizeSite\(SITE_URL\)\}\/opengraph-image/);
  assert.doesNotMatch(layout, /\/icon\.svg/, "默认 OG 不能再是 SVG");
  assert.equal(
    (layout.match(/width:\s*1200,\s*height:\s*630,\s*alt:/g) ?? []).length,
    2,
    "openGraph.images 与 twitter.images 都要写全 width/height/alt"
  );
  assert.match(layout, /twitter:\s*\{[\s\S]*?images:\s*\[/);
  const head = /<head>([\s\S]*?)<\/head>/.exec(layout)?.[1] ?? "";
  assert.equal((head.match(/<script/g) ?? []).length, 1, "不得新增 <head> 内联脚本");
});

test("详情页 OG/Twitter/JSON-LD 图片均经 imgProxyUrl 绝对化，并有站点 OG 位图兜底", () => {
  assert.match(
    detail,
    /const\s+image\s*=\s*isStorableImage\(rawImage\)\s*\?\s*`\$\{SITE_ORIGIN\}\$\{imgProxyUrl\(rawImage\)\}`\s*:\s*SITE_OG_IMAGE/
  );
  assert.match(detail, /images:\s*\[image\]/g);
  assert.match(detail, /SITE_OG_IMAGE\s*=\s*`\$\{SITE_ORIGIN\}\/opengraph-image`/);
  assert.match(detail, /\.map\(\(u\)\s*=>\s*`\$\{SITE_ORIGIN\}\$\{imgProxyUrl\(u\)\}`\)/);
  assert.match(detail, /image:\s*jsonLdImages/);
  assert.match(detail, /if\s*\(!jsonLdImages\.length\)\s*jsonLdImages\.push\(SITE_OG_IMAGE\)/);
  assert.match(detail, /card:\s*"summary_large_image"/);
});

test("详情页失效帖 noindex,follow，不存在帖保持 noindex,nofollow，feedback 链接 nofollow", () => {
  assert.match(detail, /isPostInvalid\(post\)/);
  assert.match(detail, /robots:\s*\{\s*index:\s*false,\s*follow:\s*true\s*\}/);
  assert.match(detail, /robots:\s*\{\s*index:\s*false,\s*follow:\s*false\s*\}/);
  assert.match(detail, /href=\{`\/feedback\?post=\$\{post\.id\}`\}\s+rel="nofollow"/);
});
