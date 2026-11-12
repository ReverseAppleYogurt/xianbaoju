"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { IconPalette } from "./icons";
import { THEMES, THEME_CHANGE_EVENT, applyTheme, currentTheme, type ThemeKey } from "@/lib/theme";

const WORK_TITLE = "新标签页";
const BLANK_ICON = "data:,";

export default function ThemeSwitcher() {
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeKey>("light-theme");
  const wrap = useRef<HTMLDivElement>(null);
  const originalTitle = useRef<string | null>(null);
  const originalIcon = useRef<string | null>(null);
  const pathname = usePathname();

  useEffect(() => {
    // 主题真值由 applyTheme 统一维护（html[data-theme] / cookie / body class），
    // 挂载后读一次，让菜单与 SSR 状态对齐
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTheme(currentTheme());
  }, []);

  // applyTheme 是唯一写入方，UI 只订阅广播，避免 DOM / state / cookie 三份状态分叉
  useEffect(() => {
    const onChange = (e: Event) => setTheme((e as CustomEvent<ThemeKey>).detail);
    window.addEventListener(THEME_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, onChange);
  }, []);

  /**
   * 上班模式伪装放在「提交后」的 effect 里：
   * React 19 会托管 <title>，在渲染期改 document.title 会被下一次提交覆盖回去。
   * SSR 带 work-theme cookie 首访还会多一次 setTheme 提交，effect 写完仍可能被
   * metadata 改回站点名，所以额外用 MutationObserver 在伪装期间持续校准标题。
   * pathname 进依赖，客户端导航由 metadata 换掉 title/favicon 后能重新校准。
   */
  useEffect(() => {
    if (typeof document === "undefined") return;
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');

    if (theme === "work-theme") {
      // 每次进入伪装都重新快照：只记首屏标题会让退出后还原成上一页的旧标题。
      if (document.title !== WORK_TITLE) originalTitle.current = document.title;
      if (icon && icon.href !== BLANK_ICON) originalIcon.current = icon.href;
      document.title = WORK_TITLE;
      if (icon) icon.href = BLANK_ICON;

      const titleEl = document.querySelector("title");
      const observer = new MutationObserver(() => {
        // 只在被改回时纠正，避免自己触发的 mutation 造成死循环
        if (document.title !== WORK_TITLE) document.title = WORK_TITLE;
      });
      if (titleEl) {
        observer.observe(titleEl, { childList: true, characterData: true, subtree: true });
      }
      return () => observer.disconnect();
    }
    if (originalTitle.current) document.title = originalTitle.current;
    if (icon && originalIcon.current) icon.href = originalIcon.current;
  }, [theme, pathname]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 退出控件是 <a role="button">：链接语义下空格键不会触发 click，
      // 补一条键盘等价路径，避免 ARIA 按钮角色名不副实。
      const focused = document.activeElement as HTMLElement | null;
      if (focused?.hasAttribute?.("data-exit-work-mode") && (e.key === " " || e.code === "Space")) {
        e.preventDefault();
        focused.click();
        return;
      }
      // 中文输入法激活时 e.key 会变成 "Process"，用物理键码兜底；
      // 否则这个唯一的快捷键在真实 Windows 环境下等于不存在。
      const isWorkHotkey =
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        (e.key.toLowerCase() === "h" || e.code === "KeyH");
      if (isWorkHotkey) {
        e.preventDefault();
        applyTheme(currentTheme() === "work-theme" ? "light-theme" : "work-theme");
        return;
      }
      // 第二条退出路径：组合键被浏览器/输入法占用、或用户不知道快捷键时仍可脱困
      if (e.key === "Escape" && currentTheme() === "work-theme") {
        e.preventDefault();
        applyTheme("light-theme");
      }
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      // 上班模式的「退出」按钮其实是 Server Component 的服务端链接：cookie 真的
      // 写进去了才拦掉导航做即时切换；没 hydrate / chunk 失败 / JS 被禁 / cookie 被
      // 隐私策略静默拒绝时，都让浏览器跟链接走 /api/theme 兜底，绝不把用户锁在伪装里。
      if (target?.closest?.("[data-exit-work-mode]")) {
        if (applyTheme("light-theme")) e.preventDefault();
        return;
      }
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };

    window.addEventListener("keydown", onKey);
    document.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onClick);
    };
  }, []);

  const choose = (key: ThemeKey) => {
    applyTheme(key);
    setOpen(false);
  };

  return (
    <div ref={wrap} style={{ position: "relative" }}>
      <button
        type="button"
        className="nav-link"
        aria-label="切换主题"
        title="切换主题（⌘/Ctrl + Shift + H 一键上班模式）"
        onClick={() => setOpen((v) => !v)}
      >
        <IconPalette />
        <span className="nav-label">主题</span>
      </button>
      {open && (
        <div className="contextmenu" style={{ right: 0, top: 36, left: "auto", minWidth: 120 }}>
          {THEMES.map((t) => (
            <button key={t.key} type="button" onClick={() => choose(t.key)}>
              <span
                style={{
                  width: 14,
                  color: theme === t.key ? "var(--color-primary)" : "transparent",
                }}
              >
                ✓
              </span>
              {t.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
