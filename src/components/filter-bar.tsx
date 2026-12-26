import {
  EMPTY_FILTERS,
  hasPostFilters,
  postFilterQuery,
  type PostFilters,
} from "@/lib/post-filters";
import { POST_CATEGORIES } from "@/lib/post-categories";

/**
 * 列表筛选条：纯 Server Component 的 GET 表单，没有 "use client"、没有 onChange。
 *
 * 状态全在 URL query 里，所以「复制地址给别人」「刷新」「浏览器后退」「翻页」
 * 都自动保持条件；禁用 JS 也能筛选。分页器会把 base 里的 query 拆成 hidden
 * 字段，不需要这里重复处理 page。
 */
export default function FilterBar({
  base,
  q,
  filters,
  platforms,
  total,
}: {
  base: string;
  q?: string;
  filters: PostFilters;
  platforms: string[];
  total?: number;
}) {
  const active = hasPostFilters(filters);
  const clearHref = `${base}${postFilterQuery(EMPTY_FILTERS, q)}`;

  return (
    <form
      className="filter-bar"
      action={base}
      method="get"
      style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 12 }}
    >
      {q ? <input type="hidden" name="q" value={q} /> : null}

      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
        品类
        <select
          className="select"
          name="category"
          defaultValue={filters.category}
          aria-label="品类"
        >
          <option value="">全部品类</option>
          {POST_CATEGORIES.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
      </label>

      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
        平台
        <select
          className="select"
          name="platform"
          defaultValue={filters.platform}
          aria-label="平台"
        >
          <option value="">全部平台</option>
          {/* URL 里带了下拉中不存在的平台时也要回显，避免「条件生效但界面显示全部平台」 */}
          {filters.platform && !platforms.includes(filters.platform) ? (
            <option key={filters.platform} value={filters.platform}>
              {filters.platform}（当前）
            </option>
          ) : null}
          {platforms.map((platform) => (
            <option key={platform} value={platform}>
              {platform}
            </option>
          ))}
        </select>
      </label>

      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
        价格
        <input
          className="select"
          type="number"
          name="minPrice"
          min="0"
          step="0.01"
          placeholder="最低"
          aria-label="最低价"
          defaultValue={filters.minPrice ?? ""}
          style={{ width: 82 }}
        />
        <span aria-hidden="true">–</span>
        <input
          className="select"
          type="number"
          name="maxPrice"
          min="0"
          step="0.01"
          placeholder="最高"
          aria-label="最高价"
          defaultValue={filters.maxPrice ?? ""}
          style={{ width: 82 }}
        />
      </label>

      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
        时间
        <input
          className="select"
          type="date"
          name="dateFrom"
          aria-label="开始日期"
          defaultValue={filters.dateFrom}
          style={{ width: 132 }}
        />
        <span aria-hidden="true">–</span>
        <input
          className="select"
          type="date"
          name="dateTo"
          aria-label="结束日期"
          defaultValue={filters.dateTo}
          style={{ width: 132 }}
        />
      </label>

      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
        <input type="checkbox" name="coupon" value="1" defaultChecked={filters.coupon} />
        只看有券
      </label>

      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
        <input type="checkbox" name="hideAds" value="1" defaultChecked={filters.hideAds} />
        隐藏广告
      </label>

      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
        <input type="checkbox" name="showExpired" value="1" defaultChecked={filters.showExpired} />
        显示已失效
      </label>

      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
        <input
          type="checkbox"
          name="hideDuplicates"
          value="1"
          defaultChecked={filters.hideDuplicates}
        />
        隐藏疑似重复
      </label>

      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
        排序
        <select className="select" name="sort" defaultValue={filters.sort} aria-label="排序">
          <option value="latest">最新发布</option>
          <option value="priceAsc">价格从低到高</option>
          <option value="priceDesc">价格从高到低</option>
        </select>
      </label>

      <button className="btn" type="submit">
        筛选
      </button>
      {active ? (
        <a className="btn btn-ghost" href={clearHref}>
          清除
        </a>
      ) : null}
      {active && typeof total === "number" ? (
        <span className="dim" style={{ fontSize: 12 }}>
          命中 {total} 条 · 筛选中暂不自动追加新帖
        </span>
      ) : null}
      {filters.minPrice !== null || filters.maxPrice !== null ? (
        <span className="dim" style={{ fontSize: 12 }}>
          按价格筛选不含未标价线报
        </span>
      ) : null}
      {filters.dateFrom !== "" || filters.dateTo !== "" ? (
        <span className="dim" style={{ fontSize: 12 }}>
          按发布时间筛选，含起止当天
        </span>
      ) : null}
    </form>
  );
}
