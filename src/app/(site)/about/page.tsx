import fs from "node:fs";
import path from "node:path";

import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "关于本站",
  description: "线报局是什么、线报来源、免责声明与联系方式。",
  alternates: { canonical: "/about" },
};

type ChangelogEntry = {
  title: string;
  items: string[];
};

function readChangelog(): ChangelogEntry[] | null {
  // standalone 部署下 CHANGELOG.md 可能不在镜像里，读失败就显示兜底文案
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), "CHANGELOG.md"), "utf8");
    const sections = raw
      .split("\n## ")
      .slice(1)
      .slice(0, 3)
      .map((section) => {
        const lines = section.split("\n");
        const title = lines[0].trim();
        const items = lines
          .slice(1)
          .filter((line) => line.trimStart().startsWith("- "))
          .map((line) => line.trimStart().slice(2).trim())
          .slice(0, 6);
        return { title, items };
      })
      .filter((entry) => entry.title.length > 0 && entry.items.length > 0);
    return sections.length > 0 ? sections : null;
  } catch {
    return null;
  }
}

export default function AboutPage() {
  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        关于本站
      </div>

      <div className="post-body" style={{ paddingTop: 0, fontSize: 14 }}>
        <p>
          线报局是一个实时聚合全网优惠信息与羊毛线报的站点。我们把微博博主、豆瓣小组、论坛与电商官方活动里的信息抓取回来，做清洗、去重、AI
          压缩标题，再用「一行一条」的方式呈现——不点开就能判断值不值得看。
        </p>
        <p>
          每一条线报都有明确的频道前缀（来自哪个源）、平台标签、发布时间与热度，点击后进入详情，可以看到完整攻略与直达链接。
        </p>

        <h2 id="disclaimer" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          免责声明
        </h2>
        <p>
          本站线报均来自公开渠道或用户投稿，价格、库存、活动规则以商家页面为准。本站不售卖任何商品，不承担交易纠纷责任；涉及第三方平台的活动请自行判断风险。
        </p>
        <p>如内容侵犯了你的权益，请通过下方联系方式提供链接与权属证明，我们会在 24 小时内处理。</p>

        {/* cps-disclosure:start */}
        <h2 id="cps-disclosure" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          推广链接与佣金说明
        </h2>
        <p>
          本站部分链接（活动入口、推广位、商品按钮）为电商联盟推广链接，包含京东联盟、多多进宝、淘宝联盟等。通过这些链接产生的符合条件的订单，本站可能获得平台佣金；佣金不额外增加你的购买价格，也不作为线报排序依据。价格、库存、活动规则以商家页面为准，交易纠纷由平台与商家处理。
        </p>
        {/* cps-disclosure:end */}

        <h2 id="contact" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          联系我们
        </h2>
        <p>
          反馈与纠错：<Link href="/feedback">留言反馈</Link>
          <br />
          线报交流：<Link href="/about/group">线报交流群</Link>（失效线报第一时间互助）
          <br />
          友链交换：请先在站内上线本站链接，再提交申请。
        </p>

        <h2 id="tech" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          技术说明
        </h2>
        <p>
          本站使用 Next.js 16（App Router / RSC）构建，信息流通过 SSE 实时增量推送，数据层为
          SQLite（WASM 版，便于零依赖部署），生产环境可平滑切换到 PostgreSQL。主题支持默认 / 暗黑 /
          上班伪装三态，快捷键 ⌘/Ctrl + Shift + H。
        </p>

        <h2 id="changelog" style={{ fontSize: 15, margin: "22px 0 8px" }}>
          最近更新
        </h2>
        {(() => {
          const entries = readChangelog();
          if (!entries) {
            return <p style={{ color: "var(--color-text-secondary)" }}>详见项目 CHANGELOG.md。</p>;
          }
          return (
            <div style={{ marginBottom: 4 }}>
              {entries.map((entry) => (
                <div key={entry.title} style={{ marginBottom: 14 }}>
                  <h3 style={{ fontSize: 14, margin: "0 0 6px" }}>{entry.title}</h3>
                  <ul style={{ paddingLeft: 20, margin: 0 }}>
                    {entry.items.map((item, index) => (
                      <li
                        key={index}
                        style={{ color: "var(--color-text-secondary)", lineHeight: 1.8 }}
                      >
                        {item}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          );
        })()}
      </div>
    </>
  );
}
