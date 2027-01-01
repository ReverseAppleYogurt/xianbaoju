import { headers } from "next/headers";
import BackToTop from "@/components/back-to-top";
import ClickTracker from "@/components/click-tracker";
import VisitConfirmTracker from "@/components/visit-confirm-tracker";
import Footer from "@/components/footer";
import Masthead from "@/components/masthead";
import Sidebar from "@/components/sidebar";
import { getChannels } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default async function SiteLayout({ children }: { children: React.ReactNode }) {
  const channels = await getChannels();
  // proxy 已把真实 pathname 覆盖写入 x-pathname：仅 /c/<slug> 页面高亮侧栏对应频道
  const pathname = (await headers()).get("x-pathname") ?? "";
  const activeSlug = /^\/c\/([^/]+)\/?$/.exec(pathname)?.[1];
  // 主导航高亮对齐 Masthead 的 NAV key（home/huodong/rank/push/about/help）；
  // 详情页 / 频道页 / 搜索页等不属于主导航项，不强制高亮「首页」。
  const activeNav =
    /^\/(huodong|rank|push|about|help)(?:\/|$)/.exec(pathname)?.[1] ??
    (pathname === "/" ? "home" : undefined);
  // 侧栏只需要 6 个字段：description / id / sort / is_active 不往 flight 里塞。
  // layout 在每一页都会渲染，省下的字节是逐页重复的。
  const sidebarChannels = channels.map((c) => ({
    slug: c.slug,
    name: c.name,
    prefix: c.prefix,
    color: c.color,
    grp: c.grp,
    post_count: c.post_count,
  }));

  return (
    <>
      <a href="#main-content" className="skip-link">
        跳到主内容
      </a>
      <Masthead active={activeNav} />
      <div className="layout">
        <Sidebar channels={sidebarChannels} activeSlug={activeSlug} />
        <main className="main" id="main-content">
          {children}
        </main>
      </div>
      <Footer />
      <ClickTracker />
      <VisitConfirmTracker />
      <BackToTop />
    </>
  );
}
