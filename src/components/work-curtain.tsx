/**
 * 「上班模式」伪装层：**Server Component**。
 *
 * 遮罩 99% 的时间是 `display:none`，退出按钮带 `data-exit-work-mode`，
 * 由全站已加载的 ThemeSwitcher 用事件委托接管，这里零客户端 JS。
 *
 * 但遮罩一旦显示就会盖住顶栏（含主题菜单），它是用户唯一能看到的界面，
 * 所以退出入口必须自身可见、可聚焦、可被辅助技术读到：装饰性元素单独
 * `aria-hidden`，容器不再整体隐藏，按钮保留语义与明确的 aria-label。
 */
export default function WorkCurtain() {
  return (
    <div className="work-curtain">
      <div className="fake-logo" aria-hidden="true">
        线报局
      </div>
      <div className="fake-search" aria-hidden="true">
        搜索或输入网址
      </div>
      <div className="fake-tiles" aria-hidden="true">
        {["文档", "邮箱", "日历", "云盘", "会议", "表格"].map((name) => (
          <div className="fake-tile" key={name}>
            <i>{name.slice(0, 1)}</i>
            {name}
          </div>
        ))}
      </div>
      <button
        type="button"
        className="work-exit"
        data-exit-work-mode
        aria-label="退出上班模式"
        title="退出上班模式（Esc / ⌘⇧H / Ctrl+Shift+H）"
      >
        退出上班模式
        <kbd>Esc</kbd>
      </button>
    </div>
  );
}
