/**
 * 联盟凭据自检：一条命令回答「现在到底能不能真转出推广链接」。
 *
 * 用法（在项目根执行）：
 *   npm run affiliate:check
 *   AFFILIATE_TEST_MATERIAL=https://jingfen.jd.com/detail/123456789.html npm run affiliate:check
 *   AFFILIATE_TEST_MATERIAL=https://pro.jd.com/mall/active/<ID>/index.html npm run affiliate:check
 *
 * 默认物料：仅 sceneId=2 回落到主站 SKU（https://item.jd.com/100012043978.html）；
 * sceneId=1 下主站 SKU 固定返回业务码 2001707，未显式传 AFFILIATE_TEST_MATERIAL 时
 * 直接提示并以 exit 2 退出，不发网关请求。
 *
 * 京东会真实调用一次 jd.union.open.promotion.common.get（消耗 1 次配额）：
 *   - 成功：打印生成的推广链接（截断），说明凭据 + 权限 + 站点/推广位全部就绪；
 *   - 失败：只打印网关 code / zh_desc（已脱敏），常见 21 app_key 无效、16 签名错误、
 *     24 时间戳非法、无转链权限，不用再靠猜。
 * 拼多多/淘宝只报配置状态，不真实调用（方法名/权限包差异大，误报没意义）。
 *
 * 安全约定（对齐 affiliate-report.mjs）：不打印 app_secret；网关回显文案里的
 * appKey/pid/positionId 一律替换成 ***；不 dump 原始响应体。
 */
import {
  buildPromotionParams,
  deepAssertPublic,
  parseClickUrl,
  readJdUnionConfig,
  signParams,
} from "../src/lib/jd-union.ts";
import { extractJdGatewayResult } from "../src/lib/jd-union-pure.ts";
import { readPddUnionConfig } from "../src/lib/pdd-union.ts";
import { readTbMaterialConfig } from "../src/lib/tb-material.ts";
import { readTbUnionConfig } from "../src/lib/tb-union.ts";
import { readVipUnionConfig } from "../src/lib/vip-union.ts";

const ENV_KEYS = [
  "JD_UNION_ENABLED",
  "JD_UNION_APP_KEY",
  "JD_UNION_APP_SECRET",
  "JD_UNION_PID",
  "JD_UNION_SITE_ID",
  "JD_UNION_POSITION_ID",
  "JD_UNION_API_URL",
  "JD_UNION_SCENE_ID",
  "VIP_UNION_ENABLED",
  "VIP_UNION_PID",
  "TB_MATERIAL_ENABLED",
  "TB_MATERIAL_METHOD",
];

const jd = readJdUnionConfig();
const tbMaterial = readTbMaterialConfig();

const mask = (value) => {
  const v = String(value ?? "").trim();
  if (!v) return "(未设置)";
  if (v.length <= 8) return `${v.slice(0, 2)}***`;
  return `${v.slice(0, 4)}***${v.slice(-4)} (len=${v.length})`;
};

/** 密钥类只报「已设置 + 长度」，绝不回显任何字符 */
const maskSecret = (value) => {
  const v = String(value ?? "").trim();
  return v ? `(已设置, len=${v.length})` : "(未设置)";
};

/** 网关错误文案会回显 app_key / pid：按已知值替换后再打印 */
function redact(text) {
  let out = String(text ?? "");
  for (const value of [jd?.appKey, jd?.appSecret, jd?.pid, jd?.positionId]) {
    const v = String(value ?? "").trim();
    if (v.length >= 6) out = out.split(v).join("***");
  }
  return out.slice(0, 160);
}

const shortLink = (url) => {
  const s = String(url ?? "");
  return s.length <= 64 ? s : `${s.slice(0, 64)}…`;
};

console.log("=== 环境变量 ===");
for (const key of ENV_KEYS) {
  const raw = (process.env[key] ?? "").trim();
  let shown;
  if (key.endsWith("_SECRET")) shown = maskSecret(raw);
  else if (key.endsWith("API_URL")) shown = raw || "(未设置)";
  else shown = mask(raw);
  console.log(`${key.padEnd(24)} ${shown}`);
}

console.log("\n=== 配置解析 ===");
console.log(`京东   ${jd ? "已启用" : "未启用（缺项或 JD_UNION_ENABLED≠1）"}`);
console.log(`拼多多 ${readPddUnionConfig() ? "已启用" : "未启用（缺项或 PDD_UNION_ENABLED≠1）"}`);
console.log(`淘宝   ${readTbUnionConfig() ? "已启用" : "未启用（缺项或 TB_UNION_ENABLED≠1）"}`);
console.log(
  `唯品会 ${readVipUnionConfig() ? "已启用（PID 已配置；API 转链未接入）" : "未启用（缺项或 VIP_UNION_ENABLED≠1）"}`
);
console.log(
  `淘宝物料 ${tbMaterial ? "已启用" : "未启用（缺项或 TB_MATERIAL_ENABLED≠1 / TB_MATERIAL_METHOD 未设置）"}`
);

if (!jd) {
  console.log(
    "\n京东：配置不完整，转链保持 disabled（零请求）。按 .env.example 补全上面标 (未设置) 的项。"
  );
  process.exit(1);
}

const explicitMaterial = (process.env.AFFILIATE_TEST_MATERIAL || "").trim();
if (!explicitMaterial && jd.sceneId === "1") {
  console.log(
    "\nsceneId=1 下主站 SKU 固定返回业务码 2001707；请显式传 AFFILIATE_TEST_MATERIAL，" +
      "如 https://jingfen.jd.com/detail/<ID>.html 或 https://pro.jd.com/mall/active/<ID>/index.html。"
  );
  console.log("未发网关请求，退出。");
  process.exit(2);
}
const material = explicitMaterial || "https://item.jd.com/100012043978.html";
console.log(`\n=== 京东真实转链（物料 ${material}）===`);
console.log(`api      ${jd.apiUrl}`);
console.log(`appKey   ${mask(jd.appKey)}`);
console.log(`pid      ${mask(jd.pid)}`);
console.log(`siteId   ${jd.siteId}`);
console.log(`position ${mask(jd.positionId)}`);
console.log(`sceneId  ${jd.sceneId}`);

const params = buildPromotionParams(jd, material, { subUnionId: "affiliate_check" });
// 自检必须证明「我们算的 sign 与网关一致」：signParams 会把传入对象的全部 key 拼进去，
// 所以要把 sign 摘掉再算一次，直接拿含 sign 的对象比会永远不相等。
const { sign, ...unsigned } = params;
if (sign !== signParams(unsigned, jd.appSecret)) {
  console.error("内部错误：签名函数不稳定（buildPromotionParams 与 signParams 结果不一致）");
  process.exit(2);
}

try {
  await deepAssertPublic(jd.apiUrl);
} catch (err) {
  console.error(`apiUrl 未通过公网校验：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

let status = 0;
let text = "";
try {
  const res = await fetch(jd.apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: new URLSearchParams(params).toString(),
    // 与生产 transport 对齐：不自动跟随重定向，避免被 302 到内网
    redirect: "manual",
    signal: AbortSignal.timeout(jd.timeoutMs * 4),
  });
  status = res.status;
  text = await res.text();
} catch (err) {
  console.error(`请求失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

console.log(`HTTP ${status}`);
if (status >= 300 && status < 400) {
  console.error("网关返回重定向（已按 manual 停止跟随），请检查 JD_UNION_API_URL 是否被劫持。");
  process.exit(1);
}

let payload = null;
try {
  payload = JSON.parse(text);
} catch {
  /* 非 JSON 时下面按原文脱敏片段报错 */
}

const errorResponse = payload && payload.error_response;
// 响应体定位/解析收敛到纯函数：兼容 responce 拼写与 getResult/result 字段漂移
const gatewayResult = payload ? extractJdGatewayResult(payload) : null;

// 成功判据只认「真的拿到了推广链接」：code=200 但 clickURL 为空、或 data 是字符串
// 都算失败（后者由 parseClickUrl 递归解析，京东确实会把 data 塞成字符串化 JSON）。
const clickUrl = parseClickUrl(text);

if (clickUrl) {
  console.log(`结论：成功，已生成推广链接 ${shortLink(clickUrl)}`);
  console.log(
    "\n凭据可用：npm run affiliate:backfill -- --limit 5  先 dry-run 看命中，再 --apply 写库。"
  );
  process.exit(0);
}

if (errorResponse) {
  console.log(
    `结论：失败 code=${errorResponse.code} ${redact(errorResponse.zh_desc || errorResponse.en_desc || "")}`
  );
} else if (gatewayResult) {
  console.log(
    `结论：失败 网关 code=${gatewayResult.code || "(空)"} ${redact(gatewayResult.message)}；未取到 clickURL`
  );
} else {
  console.log(`结论：无法识别响应（HTTP ${status}）：${redact(text)}`);
}

console.log("\n常见原因：21 app_key 无效 / 16 签名错误 / 24 时间戳非法 / 应用未申请转链权限 /");
console.log("pid、siteId、positionId 与 appKey 不属于同一联盟账号。");
process.exit(1);
