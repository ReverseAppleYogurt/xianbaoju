import Link from "next/link";

export default function NotFound() {
  return (
    <div
      style={{
        minHeight: "70vh",
        display: "grid",
        placeItems: "center",
        padding: 40,
        textAlign: "center",
      }}
    >
      <div>
        <div style={{ fontSize: 48, fontWeight: 700, color: "var(--color-text-tertiary)" }}>
          404
        </div>
        <p style={{ color: "var(--color-text-secondary)", margin: "10px 0 20px" }}>
          页面不存在或已下线。
        </p>
        <div
          style={{
            display: "flex",
            gap: 10,
            flexWrap: "wrap",
            justifyContent: "center",
          }}
        >
          <Link className="btn btn-primary" href="/">
            回到首页
          </Link>
          <Link className="btn" href="/nav">
            浏览全部频道
          </Link>
        </div>
      </div>
    </div>
  );
}
