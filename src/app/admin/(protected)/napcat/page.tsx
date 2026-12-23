import NapcatLoginPanel from "@/components/admin-napcat-login";
import { requireAdmin } from "@/lib/guard";

export const dynamic = "force-dynamic";

export default async function AdminNapcatPage() {
  await requireAdmin();

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        QQ 登录
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          NapCat 扫码登录 · 只读查看在线状态与最新二维码
        </span>
      </div>
      <NapcatLoginPanel />
    </>
  );
}
