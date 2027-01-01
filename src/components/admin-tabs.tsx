"use client";

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export type AdminTabItem = {
  key: string;
  label: string;
  /** 选中该标签时显示在内容上方的口径说明（例如 365 天采样说明）。 */
  note?: string;
  content: ReactNode;
};

/**
 * 后台统计面板内的标签切换：把同一面板的多张图合成一张、用按钮切换时间范围/维度。
 * 纯客户端状态（useState），图表仍由服务端渲染后作为 ReactNode 传入，不引入新依赖。
 * 可访问性：role=tablist/tab/tabpanel + aria-selected/aria-controls，支持方向键/Home/End。
 */
export default function AdminTabs({
  tabs,
  ariaLabel,
}: {
  tabs: AdminTabItem[];
  ariaLabel: string;
}) {
  const uid = useId().replace(/:/g, "");
  const [active, setActive] = useState(tabs[0]?.key ?? "");
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  if (tabs.length === 0) return null;
  const current = tabs.find((t) => t.key === active) ?? tabs[0];

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex((t) => t.key === current.key);
    let next = index;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (index + 1) % tabs.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp")
      next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    else return;
    e.preventDefault();
    setActive(tabs[next].key);
    buttons.current[next]?.focus();
  };

  return (
    <div>
      <div className="admin-tabs" role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown}>
        {tabs.map((t, i) => {
          const selected = t.key === current.key;
          return (
            <button
              key={t.key}
              ref={(el) => {
                buttons.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`${uid}-tab-${t.key}`}
              aria-selected={selected}
              aria-controls={`${uid}-panel-${t.key}`}
              tabIndex={selected ? 0 : -1}
              className={`tab${selected ? " active" : ""}`}
              onClick={() => setActive(t.key)}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      <div
        role="tabpanel"
        id={`${uid}-panel-${current.key}`}
        aria-labelledby={`${uid}-tab-${current.key}`}
      >
        {current.note ? (
          <div className="dim" style={{ fontSize: 12, marginBottom: 8 }}>
            {current.note}
          </div>
        ) : null}
        {current.content}
      </div>
    </div>
  );
}
