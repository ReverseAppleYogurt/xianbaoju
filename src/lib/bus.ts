export type FeedEvent = {
  id: number;
  channel_slug: string;
  channel_name: string;
  channel_prefix: string;
  channel_color: string;
  title: string;
  content: string;
  platform: string;
  price: number | null;
  hot: number;
  published_at: string;
  comment_count: number;
  /** 是否有我方转链（0/1），与列表排序同口径；缺省按 0 处理 */
  monetizable?: number;
};

type Listener = (event: FeedEvent) => void;

const g = globalThis as unknown as { __zhxbBus?: Set<Listener> };

function bus(): Set<Listener> {
  if (!g.__zhxbBus) g.__zhxbBus = new Set();
  return g.__zhxbBus;
}

export function publish(event: FeedEvent) {
  for (const fn of bus()) {
    try {
      fn(event);
    } catch {
      /* 单个连接异常不影响其他订阅者 */
    }
  }
}

export function subscribe(fn: Listener): () => void {
  bus().add(fn);
  return () => {
    bus().delete(fn);
  };
}

export function subscriberCount(): number {
  return bus().size;
}
