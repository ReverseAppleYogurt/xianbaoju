#!/usr/bin/env node
/**
 * domutils@4 兼容补丁（postinstall，幂等）。
 *
 * 背景：domutils<=4.0.2 命中 GHSA high 告警，修复版 4.1.2 改为 ESM-only，
 * 且入口不再重导出 domhandler 的 6 个 helper；而 cheerio@1.2.0 / css-select@5.2.2
 * 仍默认 adapter=DomUtils 并直接调用 DomUtils.isTag 等，导致 cheerio.load 抛
 * TypeError: adapter.isTag is not a function。依赖侧暂无适配版本，只能在安装后
 * 给 domutils@4 的入口补上向后兼容的重导出（helper 来自 domutils 自己嵌套的 domhandler@6）。
 *
 * 行为：
 * - 以脚本自身位置解析仓库根，不依赖 cwd；
 * - 未安装 domutils 时跳过（退出 0，不阻断特殊安装）；非 4.x 时 no-op 退出 0；
 * - 4.x 但缺少 dist/index.js 时视为异常，退出 1；
 * - 以固定 marker 判定幂等，已打过补丁则 no-op。
 * - 部署提示：CD 包排除 Dockerfile（信任根）；deps/builder 两阶段 postinstall 所需的本脚本，
 *   必须在服务器 root-owned /etc/xianbaoju/Dockerfile 的 npm ci 之前 COPY；改 Dockerfile 后需手工同步该文件。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = "/* xbj-domutils-v4-compat */";
const COMPAT_EXPORT =
  'export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from "domhandler";';

const root = fileURLToPath(new URL("..", import.meta.url));
const pkgDir = join(root, "node_modules", "domutils");
const pkgJsonPath = join(pkgDir, "package.json");

if (!existsSync(pkgJsonPath)) {
  console.log("[domutils-compat] 未找到 node_modules/domutils，跳过（不阻断安装）");
  process.exit(0);
}

let version;
try {
  version = JSON.parse(readFileSync(pkgJsonPath, "utf8")).version;
} catch (error) {
  console.error(`[domutils-compat] 读取 ${pkgJsonPath} 失败：${error?.message ?? error}`);
  process.exit(1);
}

if (typeof version !== "string" || !version.startsWith("4.")) {
  console.log(`[domutils-compat] domutils@${version} 非 4.x，无需补丁`);
  process.exit(0);
}

const jsEntry = join(pkgDir, "dist", "index.js");
const dtsEntry = join(pkgDir, "dist", "index.d.ts");

if (!existsSync(jsEntry)) {
  console.error(
    `[domutils-compat] domutils@${version} 缺少 dist/index.js（${jsEntry}），无法打补丁`
  );
  process.exit(1);
}

/** 在文件末尾追加兼容导出；已含 marker 时 no-op。 */
function patchEntry(file, label) {
  const content = readFileSync(file, "utf8");
  if (content.includes(MARKER)) return "already";
  const separator = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  writeFileSync(file, `${content}${separator}${MARKER}\n${COMPAT_EXPORT}\n`, "utf8");
  return `patched ${label}`;
}

const jsResult = patchEntry(jsEntry, "dist/index.js");
const dtsResult = existsSync(dtsEntry)
  ? patchEntry(dtsEntry, "dist/index.d.ts")
  : "missing dist/index.d.ts (skipped)";

const changed = [jsResult, dtsResult].some((result) => result.startsWith("patched"));
console.log(
  `[domutils-compat] domutils@${version}: ${changed ? "patched" : "already patched"} ` +
    `(dist/index.js: ${jsResult}; dist/index.d.ts: ${dtsResult})`
);
