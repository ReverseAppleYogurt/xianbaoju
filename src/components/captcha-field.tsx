"use client";

import { useState } from "react";

/**
 * 图形验证码输入框 + 可点击刷新的图片。
 *
 * 为什么是客户端组件：刷新必须换 URL（`?v=`）才能绕开浏览器复用上一张图，
 * 纯 Server Component 做不到「不刷新整页换图」，而整页刷新会把用户已填的内容清空。
 *
 * 注意初始值必须是 null（SSR 与 hydration 第一次渲染都用裸 /api/captcha），
 * 用 Date.now() 当初始值会因服务端/客户端时间不同产生 hydration mismatch。
 */
export function CaptchaField({ label = "图形验证码" }: { label?: string }) {
  const [version, setVersion] = useState<number | null>(null);
  const src = version ? `/api/captcha?v=${version}` : "/api/captcha";

  return (
    <div className="field">
      <label htmlFor="captcha">{label}</label>
      <div className="captcha-row">
        <input
          id="captcha"
          name="captcha"
          inputMode="text"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={4}
          placeholder="图中 4 个字符"
          required
        />
        <button
          type="button"
          className="captcha-img"
          onClick={() => setVersion(Date.now())}
          title="看不清？点击换一张"
          aria-label="看不清？点击换一张"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- SVG 接口不经过 next/image 优化 */}
          <img src={src} alt="图形验证码" width={116} height={38} />
        </button>
      </div>
      <p className="captcha-hint">看不清可点击图片换一张（不区分大小写）</p>
    </div>
  );
}
