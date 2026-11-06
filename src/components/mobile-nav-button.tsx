"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { IconMenu } from "./icons";

/** CSS 依赖这个类名切换抽屉与遮罩，不要改名。 */
const NAV_OPEN_CLASS = "nav-open";

export default function MobileNavButton() {
  const pathname = usePathname();
  // 路由变化时用 key 重挂载来复位抽屉：
  // 在 effect 里同步 setState 会触发级联渲染（react-hooks/set-state-in-effect），重挂载更干净。
  return <NavToggle key={pathname} />;
}

function NavToggle() {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const hasOpenedRef = useRef(false);

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  // 卸载时（含路由变化导致的重挂载）保证 body class 被清掉，否则遮罩会留在页面上
  useEffect(() => {
    return () => {
      document.body.classList.remove(NAV_OPEN_CLASS);
    };
  }, []);

  // body class 与 open 保持单一数据源；只在「开 → 关」的转换里把焦点还给按钮
  useEffect(() => {
    if (open) {
      hasOpenedRef.current = true;
      document.body.classList.add(NAV_OPEN_CLASS);
      return;
    }
    document.body.classList.remove(NAV_OPEN_CLASS);
    if (hasOpenedRef.current) {
      hasOpenedRef.current = false;
      buttonRef.current?.focus({ preventScroll: true });
    }
  }, [open]);

  // Esc 关闭 + 侧栏链接点击关闭（事件委托，这样 25 个 SideLink 都不必是 client 组件）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onSideLinkClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.(".side-link")) close();
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("click", onSideLinkClick);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("click", onSideLinkClick);
    };
  }, [close]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="nav-link mobile-only mobile-nav-btn"
        aria-label={open ? "关闭菜单" : "打开菜单"}
        aria-expanded={open}
        aria-controls="site-sidebar"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
      >
        <IconMenu />
      </button>
      {open
        ? createPortal(
            // 挂到 body：.masthead 的 backdrop-filter 会成为 fixed 后代的包含块
            <button
              type="button"
              className="nav-mask"
              tabIndex={-1}
              aria-label="关闭菜单"
              onClick={close}
            />,
            document.body
          )
        : null}
    </>
  );
}
