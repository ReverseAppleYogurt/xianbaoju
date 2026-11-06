/**
 * 「上班模式」伪装层：**Server Component**。
 *
 * 以前只为那一个「退出」按钮的 onClick 就把整个组件变成 client 边界，
 * 而这个遮罩在 99% 的访问里都是 `display:none`。现在按钮带 `data-exit-work-mode`
 * 标记，由全站已加载的 ThemeSwitcher 用事件委托处理，这里零客户端 JS。
 */
export default function WorkCurtain() {
  return (
    <div className="work-curtain" aria-hidden="true">
      <div className="fake-logo">线报局</div>
      <div className="fake-search">搜索或输入网址</div>
      <div className="fake-tiles">
        {["文档", "邮箱", "日历", "云盘", "会议", "表格"].map((name) => (
          <div className="fake-tile" key={name}>
            <i>{name.slice(0, 1)}</i>
            {name}
          </div>
        ))}
      </div>
      <button type="button" className="work-exit" data-exit-work-mode>
        ⌘⇧H 退出
      </button>
    </div>
  );
}
