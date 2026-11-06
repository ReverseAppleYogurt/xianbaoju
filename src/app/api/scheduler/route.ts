import { NextRequest, NextResponse } from "next/server";
import { schedulerState } from "@/lib/scheduler";
import { isAdmin } from "@/lib/auth";
import { getSources } from "@/lib/queries";
import { isWorkerAuthorized, unauthorized } from "@/lib/worker-auth";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (!isWorkerAuthorized(req) && !(await isAdmin())) {
    return NextResponse.json(unauthorized(), { status: 401 });
  }

  const sources = (await getSources()).map((s) => ({
    id: s.id,
    name: s.name,
    active: Boolean(s.is_active),
    intervalMin: s.interval_min,
    lastRunAt: s.last_run_at,
    successRate: s.total_runs ? Math.round((s.ok_runs / s.total_runs) * 100) : null,
  }));

  return NextResponse.json({ ...schedulerState(), sources });
}
