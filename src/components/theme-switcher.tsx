"use client";

import { useEffect, useRef, useState } from "react";
import { IconPalette } from "./icons";
import { THEMES, applyTheme, currentTheme, type ThemeKey } from "@/lib/theme";

export default function ThemeSwitcher() {
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeKey>("light-theme");
  const wrap = useRef<HTMLDivElement>(null);
  const originalTitle = useRef<string | null>(null);

  useEffect(() => {
    // 主题类名由服务端写在 <body> 上，挂载后读取一次
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTheme(currentTheme());
    originalTitle.current = document.title;
  }, []);

  /**
   * 上班模式伪装放在「提交后」的 effect 里：
   * React 19 会托管 <title>，在渲染期改 document.title 会被下一次提交覆盖回去。
   */
  useEffect(() => {
    if (typeof document === "undefined") return;
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');

    if (theme === "work-theme") {
      document.title = "新标签页";
      if (icon) {
        icon.dataset.originalHref = icon.href;
        icon.href = "data:,";
      }
    } else {
      if (originalTitle.current) document.title = originalTitle.current;
      if (icon?.dataset.originalHref) {
        icon.href = icon.dataset.originalHref;
        delete icon.dataset.originalHref;
      }
    }
  }, [theme]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "h") {
        e.preventDefault();
        const next: ThemeKey = currentTheme() === "work-theme" ? "light-theme" : "work-theme";
        applyTheme(next);
        setTheme(next);
      }
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      // 上班模式的「退出」按钮在 Server Component 里，这里用事件委托接管，
      // 避免为一个 display:none 的遮罩单独建立 client 边界
      if (target?.closest?.("[data-exit-work-mode]")) {
        applyTheme("light-theme");
        setTheme("light-theme");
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
    setTheme(key);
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
