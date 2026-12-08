/**
 * Next 服务端组装 material-click 的真实写库依赖。
 * 只有 Route Handler / Server Action 可以 import：stat.ts 依赖 DB 与 Next 运行时。
 */
import { classifyTraffic, makeVisitorKey, recordStat, todayStamp } from "./stat";
import {
  materialClickPureDeps,
  trackMaterialClick,
  type MaterialClickDeps,
  type MaterialClickRequest,
} from "./material-click";

export type TrackMaterialClickFromRequestInput = {
  category: string | null | undefined;
  req: MaterialClickRequest;
};

export function trackMaterialClickFromRequest({
  category,
  req,
}: TrackMaterialClickFromRequestInput): Promise<void> {
  const deps: MaterialClickDeps = {
    ...materialClickPureDeps,
    recordStat,
    classifyTraffic,
    makeVisitorKey,
    todayStamp,
  };
  return trackMaterialClick({ category, req, deps });
}
