import { getActiveAds, getChannels, getPlatforms, listPosts, rankPosts } from "./queries";

/**
 * 采集批次结束后的读缓存预热。
 *
 * withWriteBatch 结束会硬失效全站读缓存（写后立即可见的既有契约），
 * 否则批次后的第一个访客要硬扛整页重建（2027-01-01 生产实测：首页冷态 ~1.8s，
 * 其中 COUNT ~800ms + rank 窗口聚合 ~830ms）。这里在批次收尾立即以与首页相同的
 * 口径后台重建热门查询：利用 cached() 的 in-flight 去重，预热期间到达的访客
 * 与预热共享同一次计算，预热完成后直接命中热缓存。连续多批次各自失效后
 * 各自预热即可，无需时间防抖——并发的预热调用会被 in-flight 去重天然合并。
 *
 * 预热只是加速不是正确性依赖：任何一路失败都静默忽略，不影响采集结果。
 */
export function prewarmHotReads(): void {
  void Promise.all([
    listPosts({ page: 1 }),
    rankPosts("1h"),
    getChannels(),
    getPlatforms(),
    getActiveAds(),
  ]).catch(() => {});
}
