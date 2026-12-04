"use client";

import { useRef, useState } from "react";
import { CAPTCHA_KIND_FIELD, type CaptchaKind } from "@/lib/captcha-shared";

/**
 * 验证码输入框：图形码 + 算术题备用挑战（U2 C4）。
 *
 * 为什么是客户端组件：刷新/切换必须换 URL（`?v=`）才能绕开浏览器复用上一张图，
 * 纯 Server Component 做不到「不刷新整页换图」，而整页刷新会把用户已填的内容清空。
 *
 * 初始值必须固定（graphic + null + loading）：SSR 与 hydration 第一次渲染都用同一状态，
 * 用 Date.now() 当初始值会产生 hydration mismatch。
 *
 * 提交失败后必须自动换图：Server Action 的 redirect/reuse 会复用客户端实例，
 * <img> 不重新 GET 就会展示已作废的旧票。外层 key={refreshKey} 重建组件解决这一点。
 */
export function CaptchaField({
  label = "验证码",
  refreshKey = "",
}: {
  label?: string;
  refreshKey?: string;
}) {
  return <CaptchaFieldInner key={refreshKey} label={label} seed={refreshKey} />;
}

function CaptchaFieldInner({ label, seed }: { label: string; seed: string }) {
  const [mode, setMode] = useState<CaptchaKind>("graphic");
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const loadingRef = useRef(true);

  const markReady = () => {
    loadingRef.current = false;
    setLoading(false);
  };
  const startLoad = (nextMode: CaptchaKind) => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setMode(nextMode);
    setVersion((v) => v + 1);
  };

  // refreshKey 一并进 query：光靠重挂载时版本归零，URL 与上一张完全相同，
  // 浏览器可能直接复用旧图（旧票已作废），用户就算抄对也永远 error=captcha。
  const query = `v=${version}${seed ? `-${encodeURIComponent(seed)}` : ""}`;
  const src = mode === "math" ? `/api/captcha/math?${query}` : `/api/captcha?${query}`;
  const challengeKey = `${mode}:${query}`;

  const refresh = () => startLoad(mode);
  const toggle = () => startLoad(mode === "graphic" ? "math" : "graphic");

  return (
    <div className="field">
      <label htmlFor="captcha">{label}</label>
      <div className="captcha-row">
        <input
          key={mode}
          id="captcha"
          name="captcha"
          inputMode={mode === "math" ? "numeric" : "text"}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={mode === "math" ? 2 : 4}
          placeholder={mode === "math" ? "请输入计算结果" : "图中 4 个字符"}
          required
        />
        <button
          type="button"
          className="captcha-img"
          onClick={refresh}
          disabled={loading}
          title="看不清？点击换一张"
          aria-label="看不清？点击换一张"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- SVG 接口不经过 next/image 优化 */}
          <img
            key={challengeKey}
            ref={(node) => {
              if (node?.complete && node.naturalWidth > 0) markReady();
            }}
            src={src}
            alt={mode === "math" ? "算术验证码" : "图形验证码"}
            width={116}
            height={38}
            onLoad={markReady}
            onError={markReady}
          />
        </button>
      </div>
      <input type="hidden" name={CAPTCHA_KIND_FIELD} value={mode} />
      <div className="captcha-actions">
        <button type="button" className="captcha-switch" onClick={toggle} disabled={loading}>
          {mode === "graphic" ? "换一种验证（算术题）" : "返回图形验证码"}
        </button>
      </div>
      <p className="captcha-hint">
        {mode === "math" ? "请输入两位数的计算结果" : "看不清可点击图片换一张（不区分大小写）"}
      </p>
    </div>
  );
}
