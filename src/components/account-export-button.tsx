"use client";

import { useState } from "react";
import {
  exportAccountDataAction,
  type ExportActionResult,
} from "@/app/(site)/settings/account/actions";

export default function AccountExportButton() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const onClick = async () => {
    setBusy(true);
    setError("");
    try {
      const result: ExportActionResult = await exportAccountDataAction(new FormData());
      if (!result.ok) {
        setError(result.error === "rate" ? "操作过于频繁，请稍后再试。" : "导出失败，请稍后重试。");
        return;
      }
      const url = URL.createObjectURL(new Blob([result.content], { type: result.contentType }));
      const a = document.createElement("a");
      a.href = url;
      a.download = result.filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError("导出失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="account-export">
      <button className="btn" type="button" onClick={onClick} disabled={busy}>
        {busy ? "正在生成…" : "导出我的数据"}
      </button>
      {error ? <span className="notice warn">{error}</span> : null}
    </div>
  );
}
