"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const POLL_MS = 4000;

type NapcatStatusInfo = {
  configured: boolean;
  online: boolean;
  userId?: string;
  nickname?: string;
  checkedAt: string;
  error?: string;
};

type NapcatQrInfo = {
  available: boolean;
  mtimeMs: number | null;
  size: number | null;
  reason?: string;
};

type NapcatResponse = { status: NapcatStatusInfo; qr: NapcatQrInfo };

const ERROR_TEXT: Record<string, string> = {
  onebot_not_configured: "OneBot 环境变量未配置",
  onebot_timeout: "连接 OneBot 超时（3 秒）",
  onebot_unreachable: "无法连接 OneBot（NapCat 未启动或网络不通）",
};

const QR_REASON_TEXT: Record<string, string> = {
  missing: "文件不存在",
  invalid: "文件不是有效 PNG",
  too_large: "文件超过 1MB",
};

function formatTime(value: number | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", { hour12: false });
}

/**
 * 后台 QQ 登录面板：每 4 秒轮询状态；在线显示账号信息并隐藏二维码，
 * 离线且二维码可用时直接展示 NapCat 缓存目录里的最新二维码。
 * 只读展示，不触发登录/登出/配置修改。
 */
export default function NapcatLoginPanel() {
  const [data, setData] = useState<NapcatResponse | null>(null);
  const [error, setError] = useState("");
  const [failedKey, setFailedKey] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await fetch("/api/admin/napcat", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!res.ok) {
        setError(
          res.status === 401 ? "后台会话已失效，请重新登录" : `状态获取失败（HTTP ${res.status}）`
        );
        return;
      }
      const payload = (await res.json()) as NapcatResponse;
      if (controller.signal.aborted) return;
      if (!payload || typeof payload !== "object" || !payload.status || !payload.qr) {
        setError("状态响应格式异常");
        return;
      }
      setData(payload);
      setError("");
    } catch {
      if (controller.signal.aborted) return;
      setError("状态获取失败，请稍后重试");
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, []);

  useEffect(() => {
    // 首次拉取放到定时器回调里：避免在 effect 同步阶段触发 setState 级联渲染。
    const kickoff = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => {
      clearTimeout(kickoff);
      clearInterval(timer);
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [refresh]);

  const status = data?.status;
  const qr = data?.qr;
  const online = Boolean(status?.configured && status.online);
  const qrReady = Boolean(qr?.available && qr.mtimeMs !== null);
  const qrFailed = qrReady && qr?.mtimeMs === failedKey;
  const statusError = status?.error ? (ERROR_TEXT[status.error] ?? "OneBot 状态获取失败") : "";

  return (
    <div className="panel" style={{ marginBottom: 24 }}>
      <div className="panel-head">
        <span className="panel-title">NapCat（QQ 机器人）登录状态</span>
        {!status ? (
          <span className="tag">检测中</span>
        ) : !status.configured ? (
          <span className="tag">未配置</span>
        ) : status.online ? (
          <span className="tag tag-green">在线</span>
        ) : (
          <span className="tag tag-orange">离线</span>
        )}
        {status && (
          <span className="dim" style={{ fontSize: 12 }}>
            最近检查：{formatTime(status.checkedAt)}
          </span>
        )}
        <button
          type="button"
          className="mini-btn"
          style={{ marginLeft: "auto" }}
          onClick={() => void refresh()}
        >
          立即刷新
        </button>
      </div>
      <div style={{ padding: 16 }}>
        {error && <div className="notice warn">{error}</div>}
        {!data && !error && <div className="dim">正在检测 QQ 登录状态…</div>}
        {status && !status.configured && (
          <div className="notice warn">
            OneBot 环境变量未配置（需要 ONEBOT_API_BASE / ONEBOT_TOKEN），暂时无法检测 QQ 在线状态。
          </div>
        )}
        {online && status ? (
          <div>
            <div style={{ marginBottom: 8 }}>
              <span className="tag tag-green">在线</span>{" "}
              <strong>{status.nickname || "（未取到昵称）"}</strong>{" "}
              <span className="mono dim">QQ {status.userId || "—"}</span>
            </div>
            <div className="dim" style={{ fontSize: 12 }}>
              QQ 机器人已登录，无需重复扫码；离线后本页会自动显示最新二维码。
            </div>
            {statusError && (
              <div className="notice warn" style={{ marginTop: 12, marginBottom: 0 }}>
                {statusError}
              </div>
            )}
          </div>
        ) : status ? (
          <div>
            {status.configured && !status.online && statusError && (
              <div className="notice warn">{statusError}</div>
            )}
            {qrReady && qr ? (
              qrFailed ? (
                <div className="notice warn" style={{ marginBottom: 0 }}>
                  二维码图片加载失败。
                  <button
                    type="button"
                    className="mini-btn"
                    style={{ marginLeft: 8 }}
                    onClick={() => {
                      setFailedKey(null);
                      void refresh();
                    }}
                  >
                    重试
                  </button>
                </div>
              ) : (
                <div
                  style={{
                    display: "flex",
                    gap: 16,
                    alignItems: "flex-start",
                    flexWrap: "wrap",
                  }}
                >
                  <img
                    src={`/api/admin/napcat/qr?t=${qr.mtimeMs}`}
                    alt="QQ 登录二维码"
                    width={220}
                    height={220}
                    style={{
                      imageRendering: "pixelated",
                      background: "#fff",
                      padding: 8,
                      borderRadius: 8,
                    }}
                    onError={() => setFailedKey(qr.mtimeMs)}
                  />
                  <div style={{ flex: 1, minWidth: 220 }}>
                    <div style={{ marginBottom: 6 }}>请用手机 QQ 扫描左侧二维码登录</div>
                    <div className="dim" style={{ fontSize: 12, lineHeight: 1.7 }}>
                      二维码更新时间：{qr.mtimeMs !== null ? formatTime(qr.mtimeMs) : "—"}
                      <br />
                      二维码由 NapCat 约每 2 分钟自动刷新，扫码成功后本页会自动切换为在线。
                    </div>
                  </div>
                </div>
              )
            ) : (
              <div className="notice warn" style={{ marginBottom: 0 }}>
                尚未生成二维码（等待 NapCat 重启/刷新）或挂载未生效
                {qr?.reason && QR_REASON_TEXT[qr.reason] ? `（${QR_REASON_TEXT[qr.reason]}）` : ""}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
