export default function Pagination({
  page,
  pages,
  base,
}: {
  page: number;
  pages: number;
  base: string;
}) {
  const total = Math.max(1, pages);
  const safePage = Math.min(Math.max(1, page), total);

  const [rawPath, rawQuery = ""] = base.split("?");
  const action = rawPath || "/";
  const hiddenFields: [string, string][] = [];
  if (rawQuery) {
    new URLSearchParams(rawQuery).forEach((value, key) => {
      if (key !== "page") hiddenFields.push([key, value]);
    });
  }
  const hidden = hiddenFields.map(([key, value]) => (
    <input key={`${key}:${value}`} type="hidden" name={key} value={value} />
  ));

  const href = (n: number) => {
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}page=${n}`;
  };

  const options: number[] = [];
  const start = Math.max(1, safePage - 3);
  for (let i = start; i <= Math.min(total, start + 8); i++) options.push(i);

  const prevDisabled = safePage <= 1;
  const nextDisabled = safePage >= total;

  return (
    <div className="pagination">
      <a
        className={`btn${prevDisabled ? " disabled" : ""}`}
        href={href(prevDisabled ? safePage : safePage - 1)}
        rel={prevDisabled ? undefined : "prev"}
        aria-disabled={prevDisabled ? "true" : undefined}
        tabIndex={prevDisabled ? -1 : undefined}
      >
        上一页
      </a>
      <form action={action} method="get" key={`select-${safePage}`}>
        {hidden}
        <select
          className="select"
          name="page"
          defaultValue={String(safePage)}
          aria-label="选择页码"
        >
          {safePage !== page && (
            <option value={safePage}>
              第 {page} 页（超出范围，已定位到第 {safePage} 页）
            </option>
          )}
          {options.map((n) => (
            <option key={n} value={n} aria-current={n === safePage ? "page" : undefined}>
              第 {n} 页
            </option>
          ))}
        </select>
        <button className="btn" type="submit">
          跳转
        </button>
      </form>
      <a
        className={`btn${nextDisabled ? " disabled" : ""}`}
        href={href(nextDisabled ? safePage : safePage + 1)}
        rel={nextDisabled ? undefined : "next"}
        aria-disabled={nextDisabled ? "true" : undefined}
        tabIndex={nextDisabled ? -1 : undefined}
      >
        下一页
      </a>
      <form action={action} method="get" key={`jump-${safePage}`}>
        {hidden}
        <input
          className="select"
          type="number"
          name="page"
          min={1}
          max={total}
          defaultValue={safePage}
          aria-label="跳至页码"
          style={{ width: 76 }}
        />
        <button className="btn" type="submit">
          跳至
        </button>
      </form>
    </div>
  );
}
