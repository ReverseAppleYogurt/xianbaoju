/**
 * 微博免登录抓取：访客 Cookie（visitor / incarnate）+ weibo.com ajax 接口
 * 不需要账号，也不使用任何第三方 SDK。
 *
 * 可用端点（2026-10 实测）：
 *   GET  /ajax/side/hotSearch            热搜榜
 *   GET  /ajax/statuses/search?q=        综合搜索（线报内容主要来源）
 *   GET  /ajax/feed/hottimeline          热门微博流
 *   GET  /ajax/profile/info?uid=         用户资料
 *   POST passport.weibo.com/visitor/genvisitor + visitor?a=incarnate  取访客 Cookie
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const FP = JSON.stringify({
  os: "1",
  browser: "Chrome126,0,0,0",
  fonts: "undefined",
  screenInfo: "1920*1080*24",
  plugins: "",
});

export type WeiboPost = {
  id: string;
  mblogid: string;
  uid: string;
  author: string;
  text: string;
  createdAt: string;
  /** createdAt 的 epoch 毫秒；源站未给时间或时间非法时为 undefined，排序只用它，别用格式化串 */
  createdAtMs?: number;
  url: string;
  pics: string[];
};

type CookieCache = { cookie: string; at: number };

const g = globalThis as unknown as {
  __weiboCookie?: CookieCache;
  __weiboInflight?: Promise<string>;
};

const COOKIE_TTL = 25 * 60 * 1000;

/** 取访客 Cookie（进程内缓存 25 分钟） */
export async function guestCookie(): Promise<string> {
  const now = Date.now();
  if (g.__weiboCookie && now - g.__weiboCookie.at < COOKIE_TTL) {
    return g.__weiboCookie.cookie;
  }
  if (g.__weiboInflight) return g.__weiboInflight;

  g.__weiboInflight = (async () => {
    const genRes = await fetch("https://passport.weibo.com/visitor/genvisitor", {
      method: "POST",
      headers: {
        "User-Agent": UA,
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: "https://passport.weibo.com/visitor/visitor",
      },
      body: new URLSearchParams({ cb: "gen_callback", fp: FP }),
      signal: AbortSignal.timeout(15_000),
    });
    const genText = await genRes.text();
    const tid = genText.match(/"tid":"([^"]+)"/)?.[1];
    if (!tid) throw new Error(`微博访客 tid 获取失败（${genRes.status}）`);

    const incRes = await fetch(
      `https://passport.weibo.com/visitor/visitor?a=incarnate&t=${encodeURIComponent(
        tid
      )}&w=2&c=095&gc=&cb=cross_domain&from=weibo&_rand=${Math.random()}`,
      {
        headers: { "User-Agent": UA, Referer: "https://passport.weibo.com/visitor/visitor" },
        signal: AbortSignal.timeout(15_000),
      }
    );
    const incText = await incRes.text();
    const sub = incText.match(/"sub":"([^"]+)"/)?.[1];
    const subp = incText.match(/"subp":"([^"]+)"/)?.[1];
    if (!sub || !subp) throw new Error(`微博访客 Cookie 获取失败（${incRes.status}）`);

    const cookie = `SUB=${sub}; SUBP=${subp};`;
    g.__weiboCookie = { cookie, at: Date.now() };
    return cookie;
  })();

  try {
    return await g.__weiboInflight;
  } finally {
    g.__weiboInflight = undefined;
  }
}

/**
 * 已登录 Cookie：环境变量 `WEIBO_COOKIE`（浏览器里整串 Cookie 复制过来即可）。
 * 访客 Cookie 只能搜、不能看时间线（`mymblog` 直接 403、`m.weibo.cn` 返回 -100）；
 * 配了登录 Cookie 之后，「按博主采集」就能整条时间线拉下来，不再受搜索结果稀疏的限制。
 */
function loggedCookie(): string {
  const raw = (process.env.WEIBO_COOKIE || "").trim();
  if (!raw) return "";
  // 从浏览器复制时经常带换行/制表符/全角字符（甚至首尾引号），直接塞进 header 会让 fetch 直接抛错
  return raw
    .replace(/^['"]|['"]$/g, "")
    .replace(/[\r\n\t]/g, " ")
    .replace(/[^\x20-\x7E]/g, "")
    .trim();
}

async function fetchWeiboJson<T>(url: string, referer: string, cookie: string): Promise<T> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Cookie: cookie,
      Referer: referer,
      Accept: "application/json, text/plain, */*",
      "X-Requested-With": "XMLHttpRequest",
      "Accept-Language": "zh-CN,zh;q=0.9",
    },
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`微博接口 HTTP ${res.status}`);
  const text = await res.text();
  if (!text.trim().startsWith("{")) throw new Error("微博接口返回了 HTML（可能触发风控）");
  return JSON.parse(text) as T;
}

async function apiGet<T>(url: string, referer = "https://weibo.com/"): Promise<T> {
  const custom = loggedCookie();
  if (!custom) return fetchWeiboJson<T>(url, referer, await guestCookie());

  try {
    return await fetchWeiboJson<T>(url, referer, custom);
  } catch (err) {
    // 登录 Cookie 过期时退回访客 Cookie：否则一条失效的 Cookie 会同时打挂 5 个微博源
    const fresh = await guestCookie();
    if (fresh === custom) throw err;
    return fetchWeiboJson<T>(url, referer, fresh);
  }
}

const CN_OFFSET_MS = 8 * 3600_000;

/**
 * 固定 +08 的发布时间串 `YYYY-MM-DD HH:mm:ss`，纯函数，不依赖部署机 TZ / ICU。
 * 以前用 toLocaleString("zh-CN") 会随进程时区和 ICU 版本漂移，同一帖子在不同机器上
 * 时间串不一致，且无法直接做字符串比较/解析。
 */
export function formatWeiboTime(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms + CN_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
  );
}

/**
 * 微博时间串 → 库内统一格式 `YYYY-MM-DD HH:mm:ss`，非法返回 undefined。
 * 兼容三种输入：新固定 +08 串 `YYYY-MM-DD HH:mm:ss`、ISO `YYYY-MM-DDTHH:mm:ss`、
 * 旧版 toLocaleString 产出的斜杠串 `YYYY/M/D HH:mm:ss`（历史上已入库的帖子）。
 */
export function weiboStamp(raw: string): string | undefined {
  const m = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})$/.exec(
    String(raw ?? "").trim()
  );
  if (!m) return undefined;
  const pad = (s: string) => s.padStart(2, "0");
  return `${m[1]}-${pad(m[2])}-${pad(m[3])} ${pad(m[4])}:${m[5]}:${m[6]}`;
}

function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .trim();
}

export function toPost(status: Record<string, any>): WeiboPost | null {
  const user = status.user ?? {};
  const id = String(status.idstr ?? status.id ?? "");
  const mblogid = String(status.mblogid ?? "");
  const uid = String(user.idstr ?? user.id ?? "");
  const rawText = String(status.text ?? status.longText?.longTextContent ?? "");
  if (!id || !rawText) return null;
  const text = stripHtml(rawText);
  if (!text) return null;

  const created = status.created_at ? new Date(status.created_at) : null;
  const createdMs = created?.getTime() ?? 0;
  const validMs = Boolean(createdMs) && Number.isFinite(createdMs);
  const createdAt = validMs ? formatWeiboTime(createdMs) : "";

  return {
    id,
    mblogid,
    uid,
    author: String(user.screen_name ?? ""),
    text,
    createdAt,
    createdAtMs: validMs ? createdMs : undefined,
    url: mblogid && uid ? `https://weibo.com/${uid}/${mblogid}` : `https://m.weibo.cn/detail/${id}`,
    pics: extractPics(status),
  };
}

/**
 * 取配图。三种接口返回的字段形态不同，只认 `pics` 会让整个微博系永远 0 图：
 * - 时间线（statuses/mymblog）：`pics[]`，每项有 large.url
 * - 搜索（ajax/statuses/search）：**没有 pics**，只有 `pic_ids` + `pic_num`（实测 2026-11）
 * - 部分接口：`pic_infos`，以图片 id 为 key 的对象
 */
function extractPics(status: Record<string, any>): string[] {
  const out: string[] = [];

  if (Array.isArray(status.pics)) {
    for (const p of status.pics) {
      const url = String(p?.large?.url ?? p?.url ?? "");
      if (url) out.push(url);
    }
  }

  if (status.pic_infos && typeof status.pic_infos === "object") {
    for (const key of Object.keys(status.pic_infos)) {
      const node = status.pic_infos[key] as Record<string, any> | undefined;
      const url = String(
        node?.largest?.url ?? node?.large?.url ?? node?.mw2000?.url ?? node?.original?.url ?? ""
      );
      if (url) out.push(url);
    }
  }

  if (Array.isArray(status.pic_ids)) {
    for (const raw of status.pic_ids) {
      const picId = String(raw ?? "").trim();
      // 新浪图床的 large 规格足够做列表与详情展示，且比 orj1080 稳定
      if (picId) out.push(`https://wx1.sinaimg.cn/large/${picId}.jpg`);
    }
  }

  return [...new Set(out.filter(Boolean))];
}

/** 综合搜索（按时间排序），线报内容的主入口 */
export async function searchWeibo(keyword: string, limit = 15): Promise<WeiboPost[]> {
  const url =
    `https://weibo.com/ajax/statuses/search?q=${encodeURIComponent(keyword)}` +
    `&count=${Math.min(Math.max(limit, 5), 30)}&page=1&feature=0`;
  const data = await apiGet<{ ok?: number; statuses?: Record<string, any>[] }>(url);
  // ok=-100 表示未登录/被风控：此时 statuses 为空，若不单独判会与「关键词确实没新内容」混为一谈，
  // 后台只看得到「无结果」，无法判断是该换 Cookie 还是这个源本来就没量。
  if (data.ok === -100) throw new Error("微博搜索被风控（ok=-100，Cookie 可能失效）");
  if (!data.statuses?.length) throw new Error("微博搜索无结果（可能被风控）");
  return data.statuses
    .map(toPost)
    .filter((p): p is WeiboPost => Boolean(p))
    .sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
    .slice(0, limit);
}

/** 热搜榜（话题，不含正文） */
export async function weiboHotSearch(limit = 15): Promise<WeiboPost[]> {
  const data = await apiGet<{ ok?: number; data?: { realtime?: Record<string, any>[] } }>(
    "https://weibo.com/ajax/side/hotSearch"
  );
  const list = data.data?.realtime ?? [];
  return list.slice(0, limit).map((item, i) => {
    const word = String(item.word ?? "");
    return {
      id: `hot-${i}-${word}`,
      mblogid: "",
      uid: "",
      author: "微博热搜",
      text: word,
      createdAt: "",
      url: `https://s.weibo.com/weibo?q=${encodeURIComponent(`#${word}#`)}`,
      pics: [],
    };
  });
}

/** 热门微博流 */
export async function weiboHotTimeline(limit = 15): Promise<WeiboPost[]> {
  const data = await apiGet<{ ok?: number; statuses?: Record<string, any>[] }>(
    "https://weibo.com/ajax/feed/hottimeline?since_id=0&refresh=0&group_id=102803&containerid=102803&extparam=discover%7Cnew_feed&max_id=0&count=" +
      Math.min(Math.max(limit, 5), 30)
  );
  return (data.statuses ?? [])
    .map(toPost)
    .filter((p): p is WeiboPost => Boolean(p))
    .slice(0, limit);
}

/** 是否配置了登录 Cookie（只有登录态才能拉到博主时间线） */
export function hasLoggedCookie(): boolean {
  return Boolean(loggedCookie());
}

/**
 * 博主时间线：`/ajax/statuses/mymblog` 需要登录态，访客 Cookie 会直接 403，
 * 所以这里先检查 `WEIBO_COOKIE`，没有就抛错让上层走搜索兜底。
 */
export async function userTimeline(uid: string, limit = 20): Promise<WeiboPost[]> {
  if (!loggedCookie()) throw new Error("未配置 WEIBO_COOKIE，无法拉取博主时间线");
  const data = await apiGet<{ ok?: number; data?: { list?: Record<string, any>[] } }>(
    `https://weibo.com/ajax/statuses/mymblog?uid=${encodeURIComponent(uid)}&page=1&feature=0`,
    `https://weibo.com/u/${uid}`
  );
  // Cookie 过期时接口返回 200 + ok:-100，若直接读 data.list 会得到空数组并被记为「成功但 0 条」，
  // 表现为博主频道长期空着却显示健康。这里显式报错，让 source_runs 记上失败原因。
  if (data.ok === -100) {
    throw new Error("微博时间线被风控（ok=-100，WEIBO_COOKIE 可能已过期）");
  }
  return (data.data?.list ?? [])
    .map(toPost)
    .filter((p): p is WeiboPost => Boolean(p))
    .slice(0, limit);
}

/** 搜索单页，空结果不抛异常（多页聚合时用来判断到底了） */
async function searchPage(keyword: string, page: number, count = 30): Promise<WeiboPost[]> {
  const url =
    `https://weibo.com/ajax/statuses/search?q=${encodeURIComponent(keyword)}` +
    `&count=${Math.min(Math.max(count, 5), 30)}&page=${page}&feature=0`;
  const data = await apiGet<{ ok?: number; statuses?: Record<string, any>[] }>(url);
  return (data.statuses ?? []).map(toPost).filter((p): p is WeiboPost => Boolean(p));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type AuthorQuery = {
  /** 博主昵称，多用于「按名字搜 + 只留本人」的访客兜底 */
  names?: string[];
  /** 博主 uid，登录 Cookie 下可直接拉时间线 */
  uids?: string[];
  /** 额外搜索词（默认用 names），可以补「名字 + 券/好价」，提高召回 */
  keywords?: string[];
  limit?: number;
  /** 访客兜底时每个关键词翻几页 */
  pages?: number;
};

/**
 * 按博主定向采集。
 *
 * 背景：聚合站只抓得到「最近上过栏目页」的博主，断更/进不了栏目页的博主频道就一直是空的。
 * 两条路：
 * 1. 配了 `WEIBO_COOKIE`（登录态）→ 直接拉 uid 的时间线，最完整；
 * 2. 没有登录态 → 用访客 Cookie 按昵称搜（多关键词 × 多页），只保留作者本人的微博。
 *    召回有限（一页二三十条里本人可能只有 1-2 条），但能把频道填上并持续增量。
 */
export async function searchWeiboAuthor(q: AuthorQuery): Promise<WeiboPost[]> {
  const limit = Math.min(Math.max(q.limit ?? 20, 1), 100);
  const names = (q.names ?? []).map((s) => s.trim()).filter(Boolean);
  const uids = (q.uids ?? []).map((s) => s.trim()).filter(Boolean);
  const collected = new Map<string, WeiboPost>();
  const push = (p: WeiboPost) => {
    if (p.id && !collected.has(p.id)) collected.set(p.id, p);
  };
  const sorted = () =>
    [...collected.values()]
      .sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
      .slice(0, limit);

  // 1) 登录态 + uid：整条时间线
  if (loggedCookie() && uids.length) {
    for (const uid of uids) {
      try {
        for (const post of await userTimeline(uid, limit)) push(post);
      } catch {
        /* 单个博主失败不影响其他人，下面还会走搜索兜底 */
      }
      await sleep(300);
    }
    if (collected.size) return sorted();
  }

  // 2) 访客兜底：按昵称搜多页，只留本人
  const keywords = (q.keywords?.length ? q.keywords : names).map((s) => s.trim()).filter(Boolean);
  const pages = Math.min(Math.max(q.pages ?? 2, 1), 5);
  for (const kw of keywords) {
    for (let page = 1; page <= pages; page++) {
      let list: WeiboPost[] = [];
      try {
        list = await searchPage(kw, page);
      } catch {
        break;
      }
      if (!list.length) break;
      for (const post of list) {
        if (!names.length) continue;
        if (names.some((n) => post.author.includes(n) || n.includes(post.author))) push(post);
      }
      await sleep(400);
    }
  }

  return sorted();
}
