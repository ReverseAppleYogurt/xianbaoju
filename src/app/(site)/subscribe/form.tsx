"use client";

import { useEffect, useActionState, useRef } from "react";

import { normalizeSubscribeChannel } from "@/lib/stat-collect";
import { subscribeAction, type SubscribeState } from "./actions";

const initial: SubscribeState = { ok: false, message: "" };

/** 订阅表单：渐进增强——JS 不可用时 submit 走原生 POST（server action 仍生效）。 */
export default function SubscribeForm() {
  const [state, action, pending] = useActionState(subscribeAction, initial);
  const channelRef = useRef<HTMLInputElement>(null);

  // 客户端同步 window.location.search 到隐藏字段：SSR 首帧恒为空串，避免 hydration 不一致；
  // 直接写 DOM 属性而非 effect 内 setState，避免级联渲染（react-hooks/set-state-in-effect）
  useEffect(() => {
    if (!channelRef.current) return;
    const utm = new URLSearchParams(window.location.search).get("utm_source");
    channelRef.current.value = normalizeSubscribeChannel(utm);
  }, []);

  return (
    <form action={action} style={{ display: "grid", gap: 10 }}>
      <input ref={channelRef} type="hidden" name="channel" defaultValue="" />
      <label
        htmlFor="subscribe-email"
        style={{ fontSize: 13, color: "var(--color-text-secondary)" }}
      >
        邮箱地址
      </label>
      <input
        id="subscribe-email"
        name="email"
        type="email"
        required
        maxLength={254}
        autoComplete="email"
        placeholder="you@example.com"
        style={{
          padding: "10px 12px",
          fontSize: 14,
          border: "var(--border-strong)",
          borderRadius: 6,
          background: "var(--bg)",
          color: "var(--color-text)",
        }}
      />
      <button className="btn btn-primary" type="submit" disabled={pending}>
        {pending ? "提交中…" : "订阅每日精选"}
      </button>
      {state.message ? (
        <p
          role="status"
          style={{
            margin: 0,
            fontSize: 13,
            color: state.ok ? "var(--tag-green-color)" : "var(--tag-orange-color)",
          }}
        >
          {state.message}
        </p>
      ) : null}
      <p style={{ margin: 0, fontSize: 12, color: "var(--color-text-tertiary)" }}>
        提交即表示同意接收每日精选邮件；不用于任何其他用途，可随时退订。
      </p>
    </form>
  );
}
