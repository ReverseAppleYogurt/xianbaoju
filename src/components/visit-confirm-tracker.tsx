"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

/**
 * 访客执行证明（2027-01-01，挂 (site) 布局，后台不挂）：
 * - 每次进入页面立即上报 view_confirm（path + 环境风险位）：能发出这条请求就证明页面 JS 真的执行了，
 *   同时携带 proxy 下发的 HttpOnly 令牌 cookie 供服务端校验；只发 HTTP 的脚本不会走到这里。
 * - 首次用户手势（pointerdown / keydown / touchstart / wheel）上报一次 engage，作为交互证据。
 * 上报走 sendBeacon + JSON Blob，符合 CSP connect-src 'self'；失败静默，绝不影响页面。
 * 风险位（仅统计降噪，非安全边界）：1=webdriver，2=hardwareConcurrency<=0，4=屏幕宽/高<=0，
 * 8=WebGL 渲染器命中软件渲染（SwiftShader / llvmpipe / software）。
 */
const RISK_WEBDRIVER = 1;
const RISK_NO_CPU = 2;
const RISK_ZERO_SCREEN = 4;
const RISK_SOFTWARE_GL = 8;

function send(payload: Record<string, unknown>): void {
  try {
    const body = JSON.stringify(payload);
    if (typeof navigator.sendBeacon === "function") {
      navigator.sendBeacon("/api/events", new Blob([body], { type: "application/json" }));
    } else {
      void fetch("/api/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        keepalive: true,
      }).catch(() => {});
    }
  } catch {
    /* 埋点失败绝不影响用户 */
  }
}

function computeRisk(): number {
  let risk = 0;
  try {
    if ((navigator as Navigator & { webdriver?: boolean }).webdriver === true) {
      risk |= RISK_WEBDRIVER;
    }
    if (!navigator.hardwareConcurrency || navigator.hardwareConcurrency <= 0) {
      risk |= RISK_NO_CPU;
    }
    if (window.screen && (window.screen.width <= 0 || window.screen.height <= 0)) {
      risk |= RISK_ZERO_SCREEN;
    }
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl") as WebGLRenderingContext | null;
    if (gl) {
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = String(
        (ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? ""
      );
      if (/swiftshader|llvmpipe|software/i.test(renderer)) risk |= RISK_SOFTWARE_GL;
    }
  } catch {
    /* 环境探测失败按无风险位处理 */
  }
  return risk & 31;
}

export default function VisitConfirmTracker() {
  const pathname = usePathname();
  const lastConfirmed = useRef("");
  const engaged = useRef<Set<string>>(new Set());

  useEffect(() => {
    const path = pathname || "/";
    if (lastConfirmed.current !== path) {
      lastConfirmed.current = path;
      send({ kind: "view_confirm", path, risk: computeRisk() });
    }
    const onGesture = () => {
      if (engaged.current.has(path)) return;
      if (engaged.current.size > 200) engaged.current.clear();
      engaged.current.add(path);
      send({ kind: "engage", path });
    };
    const names: Array<"pointerdown" | "keydown" | "touchstart" | "wheel"> = [
      "pointerdown",
      "keydown",
      "touchstart",
      "wheel",
    ];
    for (const name of names) window.addEventListener(name, onGesture, { passive: true });
    return () => {
      for (const name of names) window.removeEventListener(name, onGesture);
    };
  }, [pathname]);

  return null;
}
