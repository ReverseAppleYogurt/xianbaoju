import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/auth";
import { napcatQrPath, readNapcatQr } from "@/lib/napcat-admin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** 后台二维码图片：仅管理员会话可读；query 参数不参与任何路径解析。 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }

  const qr = readNapcatQr(napcatQrPath());
  if (!qr.ok) {
    return NextResponse.json(
      { error: "qr_unavailable", reason: qr.reason },
      { status: 404, headers: NO_STORE }
    );
  }

  return new NextResponse(new Uint8Array(qr.png), {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
