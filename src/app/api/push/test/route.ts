import { NextRequest, NextResponse } from "next/server";
import { sendToChannel } from "@/lib/push";
import { assertPublicUrl } from "@/lib/ssrf";
import type { PushChannel } from "@/lib/types";
import { isWorkerAuthorized, unauthorized } from "@/lib/worker-auth";

export const dynamic = "force-dynamic";

/**
 * 运维用：不落库直接验证某个通道配置是否可用
 * POST { type, config, name? }  header: x-worker-token
 *
 * 注意：这个接口本质是「让服务器主动请求一个外部地址」，
 * 一旦令牌泄露就是现成的 SSRF 原语，所以出站地址必须先过 assertPublicUrl。
 */
export async function POST(req: NextRequest) {
  if (!isWorkerAuthorized(req)) {
    return NextResponse.json(unauthorized(), { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as {
    type?: string;
    config?: unknown;
    name?: string;
  } | null;
  if (!body?.type) {
    return NextResponse.json({ error: "缺少 type" }, { status: 400 });
  }

  const cfg = (body.config ?? {}) as Record<string, unknown>;
  for (const key of ["server", "webhook", "url", "endpoint", "host"]) {
    const value = cfg[key];
    if (typeof value === "string" && value.trim()) {
      try {
        assertPublicUrl(value.trim());
      } catch (err) {
        return NextResponse.json({ error: (err as Error).message }, { status: 400 });
      }
    }
  }

  const channel: PushChannel = {
    id: 0,
    user_id: 0,
    name: body.name ?? "临时测试通道",
    type: body.type,
    config: JSON.stringify(body.config ?? {}),
    enabled: 1,
    fail_count: 0,
    created_at: "",
  };

  try {
    await sendToChannel(channel, {
      title: "[测试] 线报局推送连通性",
      body: `通道类型：${body.type}`,
      url: "/",
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 502 });
  }
}
