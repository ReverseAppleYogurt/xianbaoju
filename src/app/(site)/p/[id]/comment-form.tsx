"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { addCommentAction } from "./actions";
import { CaptchaField } from "@/components/captcha-field";
import type { CommentFormState } from "@/lib/types";

function SubmitButton() {
  // useFormStatus 必须在 <form> 内部的子组件里读：pending 期间禁用按钮防重复提交
  const { pending } = useFormStatus();
  return (
    <button className="btn btn-primary" type="submit" disabled={pending}>
      {pending ? "提交中…" : "发表评论"}
    </button>
  );
}

/** 评论表单：失败原因内联展示，失败时保留已输入内容（React 19 会自动 reset 非受控表单） */
export default function CommentForm({ postId }: { postId: number }) {
  const [state, formAction] = useActionState<CommentFormState, FormData>(addCommentAction, {});

  // React 19 的 form action 会把非受控输入重置到 defaultValue：
  // 失败时把 fields 回填进 defaultValue，成功时清空；换 key 保证 defaultValue 变化能生效。
  const formKey = state.ok ? "ok" : `err-${state.error ?? "idle"}-${state.captchaNonce ?? "init"}`;
  const author = state.ok ? "" : (state.fields?.author ?? "");
  const content = state.ok ? "" : (state.fields?.content ?? "");

  return (
    <>
      {state.error ? (
        <div className="notice warn" role="alert" aria-live="polite">
          {state.error}
        </div>
      ) : null}
      {state.ok ? (
        <div className="notice" role="status" aria-live="polite">
          评论已发表。
        </div>
      ) : null}
      <form key={formKey} className="comment-form" action={formAction}>
        <input type="hidden" name="postId" value={postId} />
        <div className="name">
          <label className="sr-only" htmlFor="comment-author">
            昵称
          </label>
          <input
            id="comment-author"
            name="author"
            placeholder="昵称（可空）"
            maxLength={20}
            defaultValue={author}
          />
        </div>
        <div style={{ flex: 1 }}>
          <label className="sr-only" htmlFor="comment-content">
            评论内容
          </label>
          <textarea
            id="comment-content"
            name="content"
            placeholder="说点什么，比如：已上车 / 券没了 / 地区无货"
            required
            maxLength={500}
            defaultValue={content}
          />
          <CaptchaField refreshKey={formKey} />
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
            <SubmitButton />
          </div>
        </div>
      </form>
    </>
  );
}
