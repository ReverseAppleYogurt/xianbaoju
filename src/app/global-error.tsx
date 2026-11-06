"use client";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="zh-CN">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          fontFamily:
            "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif",
          color: "#1c1a17",
          background: "#f4efe6",
        }}
      >
        <div style={{ textAlign: "center", padding: 32 }}>
          <h1 style={{ fontSize: 20, marginBottom: 8 }}>线报局暂时不可用</h1>
          <p style={{ fontSize: 13, color: "#6f6759", marginBottom: 18 }}>
            服务端出现异常{error.digest ? `（${error.digest}）` : ""}，请稍后再试。
          </p>
          <button
            onClick={reset}
            style={{
              height: 32,
              padding: "0 16px",
              border: "1px solid #a52a21",
              borderRadius: 2,
              background: "#c0362c",
              color: "#fdf8ee",
              cursor: "pointer",
            }}
          >
            重新加载
          </button>
        </div>
      </body>
    </html>
  );
}
