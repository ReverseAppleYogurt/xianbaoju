"use client";

import { useEffect, useRef, useState } from "react";
import { IconPalette } from "./icons";
import { THEMES, THEME_CHANGE_EVENT, applyTheme, currentTheme, type ThemeKey } from "@/lib/theme";

export default function ThemeSwitcher() {
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeKey>("light-theme");
  const wrap = useRef<HTMLDivElement>(null);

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
   * 2026-11-13 产品定义澄清：上班模式保持站点正常外观，标签页标题 / 图标也不再
   * 换成空白页那套。旧实现在这里持续校准标签信息，与「看起来就是正常站点」
   * 冲突，已移除；状态机与脱困路径保持不变。
   */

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
