import { ImageResponse } from "next/og";

/**
 * 站点默认分享图：1200×630 PNG 位图。
 *
 * 社交平台抓取器不渲染 SVG（原 /icon.svg 在分享卡片里是空白），因此用 next/og
 * 生成位图；只使用纯 CSS 几何底纹与系统字体，不请求任何外部图片/字体资源。
 */
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const alt = "线报局 · 实时线报 · 好价羊毛一网打尽";

const FONT = "system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif";

export default function OpengraphImage() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        position: "relative",
        overflow: "hidden",
        background: "linear-gradient(135deg, #1c1a17 0%, #2b2620 55%, #3a2f24 100%)",
        color: "#f7f2e8",
        fontFamily: FONT,
        padding: "72px 84px",
        flexDirection: "column",
        justifyContent: "space-between",
      }}
    >
      {/* 简洁几何底纹：纯色块，无外链图片 */}
      <div
        style={{
          position: "absolute",
          top: -140,
          right: -90,
          width: 460,
          height: 460,
          borderRadius: 230,
          border: "2px solid rgba(236, 123, 2, 0.28)",
          display: "flex",
        }}
      />
      <div
        style={{
          position: "absolute",
          top: -40,
          right: 40,
          width: 260,
          height: 260,
          borderRadius: 130,
          background: "rgba(236, 123, 2, 0.12)",
          display: "flex",
        }}
      />
      <div
        style={{
          position: "absolute",
          bottom: -180,
          left: -120,
          width: 420,
          height: 420,
          borderRadius: 210,
          border: "2px solid rgba(247, 242, 232, 0.12)",
          display: "flex",
        }}
      />
      <div
        style={{
          position: "absolute",
          bottom: 0,
          left: 0,
          width: "100%",
          height: 10,
          background: "linear-gradient(90deg, #ec7b02 0%, #f2b134 45%, #ec7b02 100%)",
          display: "flex",
        }}
      />

      <div style={{ display: "flex", alignItems: "center", gap: 22 }}>
        <div
          style={{
            width: 62,
            height: 62,
            borderRadius: 16,
            background: "#ec7b02",
            color: "#1c1a17",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: 38,
            fontWeight: 700,
          }}
        >
          线
        </div>
        <div
          style={{
            fontSize: 26,
            letterSpacing: 6,
            color: "#d9cbb6",
            display: "flex",
          }}
        >
          XIANBAOJU · 实时线报局
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
        <div
          style={{
            fontSize: 122,
            fontWeight: 700,
            letterSpacing: 10,
            lineHeight: 1.1,
            display: "flex",
          }}
        >
          线报局
        </div>
        <div
          style={{
            fontSize: 42,
            fontWeight: 500,
            color: "#f2b134",
            letterSpacing: 2,
            display: "flex",
          }}
        >
          实时线报 · 好价羊毛一网打尽
        </div>
      </div>

      <div
        style={{
          display: "flex",
          fontSize: 24,
          color: "#b7aa96",
          letterSpacing: 1,
        }}
      >
        实时监控 · AI 精选 · 好价 / 红包 / 优惠券
      </div>
    </div>,
    { ...size }
  );
}
