import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/auth";
import { fetchNapcatStatus, napcatQrPath, readNapcatQr } from "@/lib/napcat-admin";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * 后台 QQ 登录面板轮询接口：返回 NapCat 在线状态与二维码元数据。
 * 不返回二维码图片本体（由 /api/admin/napcat/qr 单独提供），也不返回文件路径或 token。
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }

  const [status, qr] = await Promise.all([
    fetchNapcatStatus(),
    Promise.resolve().then(() => readNapcatQr(napcatQrPath())),
  ]);

  const qrMeta = qr.ok
    ? { available: true, mtimeMs: qr.mtimeMs, size: qr.png.length }
    : { available: false, mtimeMs: null, size: null, reason: qr.reason };

  return NextResponse.json({ status, qr: qrMeta }, { headers: NO_STORE });
}
