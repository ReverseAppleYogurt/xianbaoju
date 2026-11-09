import { NextRequest, NextResponse } from "next/server";
import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";

/**
 * CSP 违规上报端点。浏览器只在策略拦截时发送，内容可能含页面 URL 与片段，
 * 所以只记录被违反的指令，不把原始报告体写进日志（避免把用户数据/凭据带进去）。
 */
const MAX_BODY_BYTES = 4096;

export async function POST(req: NextRequest) {
  const noContent = () => new NextResponse(null, { status: 204 });

  // 两级限流：全局硬顶保护内存/日志；能拿到可信 IP 时再叠一层 per-IP。
  // 未配 TRUST_PROXY 时 clientIp() 恒为 "local"，此时只走全局桶，避免单桶被刷满。
  if (!rateLimit("csp-report:global", 300, 60_000).ok) return noContent();
  const ip = await clientIp().catch(() => "local");
  if (ip !== "local" && !rateLimit(`csp-report:${ip}`, 30, 60_000).ok) return noContent();

  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return noContent();

  // 按字节累计，不整包 req.text()：chunked / 伪造 CL 时不会在读取阶段吃满内存
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let raw = "";
  try {
    const reader = req.body?.getReader();
    if (reader) {
      while (bytes <= MAX_BODY_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
      raw = new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
      try {
        reader.releaseLock();
      } catch {
        /* 流已 cancel，忽略 */
      }
    }
  } catch {
    /* 底层流异常也不影响页面，且不应变成 500 */
  }

  let directive = "unknown";
  try {
    const body: unknown = JSON.parse(raw.slice(0, MAX_BODY_BYTES));
    // CSP Level 3 的 report-to 送数组 [{ body: {...} }]；旧版 report-uri 送 {"csp-report": {...}}
    const first = Array.isArray(body) ? body[0] : body;
    const wrapper =
      typeof first === "object" && first !== null ? (first as Record<string, unknown>) : {};
    const inner = wrapper["csp-report"] ?? wrapper["body"] ?? wrapper;
    const report =
      typeof inner === "object" && inner !== null ? (inner as Record<string, unknown>) : {};
    const value = report["violated-directive"] ?? report["effectiveDirective"];
    if (typeof value === "string") directive = value.slice(0, 120);
  } catch {
    /* 浏览器实现不一，非法 JSON 也吞掉，不影响页面 */
  }

  console.warn(
    JSON.stringify({
      event: "csp_violation",
      directive,
      ua: (req.headers.get("user-agent") ?? "").slice(0, 120),
    })
  );
  return noContent();
}
