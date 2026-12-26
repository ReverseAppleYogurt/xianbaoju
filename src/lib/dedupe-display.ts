/**
 * 列表页「疑似重复」提示（纯函数，无 DB/DOM）。
 *
 * 只对同批 items 两两比对（单页 ≤50 条，O(n²) 可接受）；价格闸门与入库 B12 同口径：
 * 两条 price 都非空且相对差 >15% 时跳过，避免把同款不同价（往往是更好价）误标。
 * 阈值 0.90 比入库的 0.82 更保守，宁可漏标也不误标。
 */
import { similarity } from "./dedupe.ts";

export type DisplayDuplicate = { id: number; title: string; score: number };

const MAX_PEERS = 3;

function priceConflict(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null || b == null) return false;
  const diff = Math.abs(a - b) / Math.max(a, b);
  return diff > 0.15;
}

export function detectDisplayDuplicates<
  T extends { id: number; title: string; price?: number | null },
>(items: T[], threshold = 0.9): Map<number, { score: number; peers: DisplayDuplicate[] }> {
  const hits = new Map<number, DisplayDuplicate[]>();
  const push = (id: number, peer: DisplayDuplicate) => {
    const list = hits.get(id);
    if (list) list.push(peer);
    else hits.set(id, [peer]);
  };

  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      if (a.id === b.id || priceConflict(a.price, b.price)) continue;
      const score = similarity(a.title, b.title);
      if (score < threshold) continue;
      push(a.id, { id: b.id, title: b.title, score });
      push(b.id, { id: a.id, title: a.title, score });
    }
  }

  const result = new Map<number, { score: number; peers: DisplayDuplicate[] }>();
  for (const [id, peers] of hits) {
    // 分数降序、id 升序，保证 peers 与最佳分稳定可复现
    const sorted = peers.sort((x, y) => y.score - x.score || x.id - y.id).slice(0, MAX_PEERS);
    result.set(id, { score: sorted[0].score, peers: sorted });
  }
  return result;
}
