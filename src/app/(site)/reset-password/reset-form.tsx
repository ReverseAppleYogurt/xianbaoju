"use client";

import { useActionState, useState } from "react";
import { CaptchaField } from "@/components/captcha-field";
import type { LoginErrors } from "@/lib/login-errors";
import { resetPasswordAction, type ResetFormState } from "./actions";

const initial: ResetFormState = { error: "", nonce: 0 };

/** 第二步表单：错误不导航，受控输入保留；验证码票据一次性，故按 nonce 重挂载换图。 */
export default function ResetForm({ errors }: { errors: LoginErrors }) {
  const [state, action, pending] = useActionState(resetPasswordAction, initial);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");

  return (
    <form action={action}>
      {state.error ? (
        <div className="notice warn" role="alert">
          {errors[state.error] ?? "操作失败"}
        </div>
      ) : null}
      <div className="field">
        <label htmlFor="reset-code">邮箱验证码</label>
        <input
          id="reset-code"
          name="code"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          inputMode="numeric"
          pattern="\d{6}"
          maxLength={6}
          placeholder="6 位数字"
          required
          autoFocus
        />
      </div>
      <div className="field">
        <label htmlFor="reset-password">新密码</label>
        <input
          id="reset-password"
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
        <label htmlFor="reset-confirm">确认新密码</label>
        <input
          id="reset-confirm"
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
      <CaptchaField refreshKey={`reset-${state.nonce}`} />
      <button
        className="btn btn-primary"
        type="submit"
        style={{ width: "100%" }}
        disabled={pending}
      >
        {pending ? "提交中…" : "设置新密码"}
      </button>
      <p className="login-foot">
        <a href="/reset-password">验证码过期？重新获取</a>
        <span className="sep">·</span>
        <a href="/login?mode=password">返回登录</a>
      </p>
    </form>
  );
}
