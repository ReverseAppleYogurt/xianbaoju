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
 *
 * 提交失败后必须自动换图：actions.ts 的 captchaRejected 无论校验成败都会删除 zh_cap
 * cookie 并把票据置 used，而 Server Action 的 redirect 是 App Router 软导航，客户端组件
 * 实例会被复用；<img> 不重新 GET /api/captcha，用户看到的仍是已作废的旧图，之后每次
 * 提交都必然 error=captcha（被锁死）。
 * 因此把有状态部分拆成 CaptchaFieldInner，用 key={refreshKey} 重建：key 一变即卸载旧
 * <img>、挂载新 <img>，no-store 响应头保证重新出图并重新签发票据 cookie。
 * 用 key 重建（与 components/search-box.tsx 同一手法）而不是 effect 内 setState，
 * 既覆盖 URL 查询参数变化，也不会触发 react-hooks/set-state-in-effect。
 */
export function CaptchaField({
  label = "图形验证码",
  refreshKey = "",
}: {
  label?: string;
  refreshKey?: string;
}) {
  return <CaptchaFieldInner key={refreshKey} label={label} />;
}

function CaptchaFieldInner({ label }: { label: string }) {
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
