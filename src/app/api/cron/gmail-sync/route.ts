import { NextResponse, type NextRequest } from "next/server";
import { cronAuthorized } from "@/lib/cron-auth";
import { runSyncTick } from "@/lib/gmail-sync/tick";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Leaves 30 seconds of the 300-second limit for the page in flight. */
const TICK_MS = 270_000;

/** Vercel Cron, every 5 minutes. Returns counts only. */
export async function GET(request: NextRequest) {
  if (!cronAuthorized(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { inboxes, inserted } = await runSyncTick(Date.now() + TICK_MS);
  return NextResponse.json({ inboxes, inserted });
}
