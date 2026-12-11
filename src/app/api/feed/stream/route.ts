import { NextRequest } from "next/server";
import { subscribe, subscriberCount } from "@/lib/bus";
import { clientIp } from "@/lib/req";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 环境变量写错（`MAX_SSE_CLIENTS=abc`）时 Number() 得到 NaN，比较恒为 false 会让上限直接失效 */
function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const MAX_CLIENTS = positiveInt(process.env.MAX_SSE_CLIENTS, 500);
/** 单 IP 上限：全局名额是共享的，不限制的话一个人开 500 条连接就能让全站实时流不可用 */
const MAX_PER_IP = positiveInt(process.env.MAX_SSE_PER_IP, 6);

const g = globalThis as unknown as { __zhxbSsePerIp?: Map<string, number> };

function perIp(): Map<string, number> {
  if (!g.__zhxbSsePerIp) g.__zhxbSsePerIp = new Map();
  return g.__zhxbSsePerIp;
}

export async function GET(req: NextRequest) {
  const ip = await clientIp();
  if (subscriberCount() >= MAX_CLIENTS) {
    return new Response("too many connections", { status: 503 });
  }

  const scoped = ip !== "local";
  const counts = perIp();
  // 未配 TRUST_PROXY 时所有人共用 "local"：per-IP 上限 6 会变成全站只能开 6 条 SSE。
  // 这种部署只保留全局 MAX_CLIENTS 兜底。
  if (scoped && (counts.get(ip) ?? 0) >= MAX_PER_IP) {
    return new Response("too many connections", { status: 503 });
  }
  if (scoped) counts.set(ip, (counts.get(ip) ?? 0) + 1);

  const channel = req.nextUrl.searchParams.get("channel");
  const encoder = new TextEncoder();

  const holder: { controller: ReadableStreamDefaultController<Uint8Array> | null } = {
    controller: null,
  };
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;

  /** 幂等清理：清心跳、退订、关流；abort / cancel / 推送失败三处共用 */
  const cleanup = () => {
    if (closed) return;
    closed = true;

    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }

    if (unsubscribe !== null) {
      const off = unsubscribe;
      unsubscribe = null;
      off();
    }

    req.signal.removeEventListener("abort", cleanup);

    if (ip !== "local") {
      const left = (perIp().get(ip) ?? 1) - 1;
      if (left <= 0) perIp().delete(ip);
      else perIp().set(ip, left);
    }

    const controller = holder.controller;
    holder.controller = null;
    if (controller) {
      try {
        controller.close();
      } catch {
        /* 已关闭 */
      }
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      holder.controller = controller;

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          cleanup();
        }
      };

      send("ready", { ok: true, ts: Date.now() });

      unsubscribe = subscribe((event) => {
        if (channel && event.channel_slug !== channel) return;
        send("post", event);
      });

      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
        } catch {
          cleanup();
        }
      }, 20_000);

      req.signal.addEventListener("abort", cleanup);
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
