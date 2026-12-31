import Link from "next/link";
import { redirect } from "next/navigation";
import ThemeSwitcher from "@/components/theme-switcher";
import { isAdmin } from "@/lib/auth";
import { logoutAction } from "../actions";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  if (!(await isAdmin())) redirect("/admin/login");

  return (
    <div className="admin-wrap">
      <header className="admin-top">
        <Link href="/" className="brand">
          <span className="brand-mark">局</span>
          <span style={{ fontSize: 15 }}>线报局</span>
        </Link>
        <span className="tag tag-blue">后台</span>
        <nav className="nav" style={{ marginLeft: "auto" }}>
          <Link href="/admin" className="nav-link">
            概览
          </Link>
          <Link href="/admin/channels" className="nav-link">
            频道
          </Link>
          <Link href="/admin/sources" className="nav-link">
            采集
          </Link>
          <Link href="/admin/push" className="nav-link">
            推送
          </Link>
          <Link href="/admin/ads" className="nav-link">
            广告
          </Link>
          <Link href="/admin/activities" className="nav-link">
            活动
          </Link>
          <Link href="/admin/comments" className="nav-link">
            评论
          </Link>
          <Link href="/admin/feedback" className="nav-link">
            失效举报
          </Link>
          <Link href="/admin/auto-review" className="nav-link">
            自审日志
          </Link>
          <Link href="/admin/analytics" className="nav-link">
            访客数据统计
          </Link>
          <Link href="/admin/napcat" className="nav-link">
            QQ 登录
          </Link>
          <Link href="/admin/orders" className="nav-link">
            联盟订单
          </Link>
          <Link href="/admin/geo-gate" className="nav-link">
            访问闸门
          </Link>
          <Link href="/" className="nav-link" target="_blank" rel="noopener noreferrer">
            前台 ↗
          </Link>
          {/* 后台不挂 Masthead，之前 Esc / Ctrl+Shift+H 在这里恒失效；入口补上，
              上班模式的退出文案才与实际能力一致。 */}
          <ThemeSwitcher />
          <form action={logoutAction}>
            <button className="mini-btn" type="submit">
              退出
            </button>
          </form>
        </nav>
      </header>
      {children}
    </div>
  );
}
