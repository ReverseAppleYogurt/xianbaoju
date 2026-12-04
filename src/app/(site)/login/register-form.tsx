"use client";

import { useActionState, useState } from "react";
import { CaptchaField } from "@/components/captcha-field";
import type { LoginErrors } from "@/lib/login-errors";
import { registerFormAction, type RegisterFormState } from "./actions";

const initial: RegisterFormState = { error: "", nonce: 0 };

/**
 * 注册第二步（邮箱验证码 + 密码 + 图形码）。
 *
 * 为什么是客户端表单：Server Action 失败若用 redirect 回跳，服务端重渲染会清空
 * 邮箱验证码/密码/确认密码。这里用 useActionState 接收错误码、不导航，受控输入
 * 原样保留；只有验证码票据提交后必定作废，所以仅 CaptchaField 按 nonce 重挂载换图。
 */
export default function RegisterForm({
  email,
  next,
  errors,
  restartHref,
  passwordHref,
}: {
  email: string;
  next: string;
  errors: LoginErrors;
  restartHref: string;
  passwordHref: string;
}) {
  const [state, action, pending] = useActionState(registerFormAction, initial);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");

  return (
    <form action={action}>
      <input type="hidden" name="email" value={email} />
      <input type="hidden" name="next" value={next} />
      {state.error ? (
        <div className="notice warn" role="alert">
          {errors[state.error] ?? "操作失败"}
        </div>
      ) : null}
      <div className="field">
        <label htmlFor="reg-email">邮箱</label>
        <input id="reg-email" value={email} readOnly disabled />
      </div>
      <div className="field">
        <label htmlFor="code">邮箱验证码</label>
        <input
          id="code"
          name="code"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          inputMode="numeric"
          pattern="\d{6}"
          maxLength={6}
          placeholder="6 位数字"
          required
        />
      </div>
      <div className="field">
        <label htmlFor="reg-password">设置密码</label>
        <input
          id="reg-password"
          name="password"
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="new-password"
          minLength={8}
          maxLength={128}
          placeholder="至少 8 位"
          required
        />
      </div>
      <div className="field">
        <label htmlFor="reg-confirm">确认密码</label>
        <input
          id="reg-confirm"
          name="confirm"
          type="password"
          value={confirm}
          onChange={(event) => setConfirm(event.target.value)}
          autoComplete="new-password"
          minLength={8}
          maxLength={128}
          placeholder="再输一次"
          required
        />
      </div>
      <CaptchaField refreshKey={`reg-${state.nonce}`} />
      <button
        className="btn btn-primary"
        type="submit"
        style={{ width: "100%" }}
        disabled={pending}
      >
        {pending ? "提交中…" : "注册并登录"}
      </button>
      <p className="login-foot">
        <a href={restartHref}>换个邮箱</a>
        <span className="sep">·</span>
        <a href={passwordHref}>已有账号？去登录</a>
      </p>
    </form>
  );
}
