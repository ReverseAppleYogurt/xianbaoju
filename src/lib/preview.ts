import { fetchSource, type RawItem } from "./fetchers";
import type { Source } from "./types";

/** 只抓取与解析，不入库：用于后台调试选择器 */
export async function previewSource(input: {
  type: string;
  url: string;
  config: string;
}): Promise<{ count: number; items: RawItem[]; error: string; elapsedMs: number }> {
  const started = Date.now();
  const source: Source = {
    id: 0,
    name: "预览源",
    type: input.type as Source["type"],
    channel_id: 0,
    url: input.url,
    config: input.config || "{}",
    platform: "",
    interval_min: 0,
    is_active: 1,
    last_run_at: "",
    total_runs: 0,
    ok_runs: 0,
  };

  try {
    const items = await fetchSource(source);
    return {
      count: items.length,
      items: items.slice(0, 8),
      error: "",
      elapsedMs: Date.now() - started,
    };
  } catch (err) {
    return {
      count: 0,
      items: [],
      error: (err as Error).message,
      elapsedMs: Date.now() - started,
    };
  }
}
