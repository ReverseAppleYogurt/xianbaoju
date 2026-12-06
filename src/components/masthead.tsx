import Link from "next/link";
import { IconUser } from "./icons";
import MobileNavButton from "./mobile-nav-button";
import SearchBox from "./search-box";
import ThemeSwitcher from "./theme-switcher";
import { currentUser } from "@/lib/user-auth";

const NAV = [
  { href: "/", label: "首页", key: "home" },
  { href: "/huodong", label: "活动", key: "huodong" },
  { href: "/rank/1h", label: "排行", key: "rank" },
  { href: "/push", label: "推送", key: "push" },
  { href: "/about", label: "关于", key: "about" },
  { href: "/help", label: "帮助", key: "help" },
];

export default async function Masthead({ active }: { active?: string }) {
  const user = await currentUser();

  return (
    <header className="masthead">
      <div className="masthead-inner">
        <Link href="/" className="brand" aria-label="线报局首页">
          <span className="brand-mark">局</span>
          <span>线报局</span>
          <span className="brand-sub">一局掌握</span>
        </Link>

        <SearchBox />

        <nav className="nav" aria-label="主导航">
          {NAV.map((item) => (
            <Link
              key={item.key}
              href={item.href}
              className={`nav-link nav-main${active === item.key ? " active" : ""}`}
            >
              <span className="nav-label">{item.label}</span>
            </Link>
          ))}
          <Link href="/favorites" className="nav-link">
            <span className="nav-label">我的收藏</span>
          </Link>
          {user ? (
            <Link href="/footprints" className="nav-link">
              <span className="nav-label">浏览足迹</span>
            </Link>
          ) : null}
          <Link href={user ? "/favorites" : "/login"} className="nav-link">
            <IconUser />
            <span className="nav-label">{user ? user.nickname : "登录"}</span>
          </Link>
          <ThemeSwitcher />
          <MobileNavButton />
        </nav>
      </div>
    </header>
  );
}
