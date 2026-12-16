import Link from "next/link";
import type { ReactNode } from "react";

/**
 * 侧栏导航链接：**Server Component**（零客户端 JS）。
 *
 * 以前为了「点击后关闭移动端抽屉」给每个链接都加了 onClick，导致 sidebar 的
 * 25 个链接全部是 client 边界、每个在 RSC flight 里都带一份模块引用。
 * 现在关闭逻辑交给 MobileNavButton 的 document 事件委托，这里只输出一个 <Link>。
 */
export default function SideLink({
  href,
  className,
  title,
  rel,
  children,
}: {
  href: string;
  className?: string;
  title?: string;
  rel?: string;
  children: ReactNode;
}) {
  return (
    <Link href={href} className={className} title={title} rel={rel} prefetch={false}>
      {children}
    </Link>
  );
}
