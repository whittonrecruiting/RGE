import type { FeedView } from "@/lib/drafting/queries";

type Counted = { draftId: string; status: "pending" | "approved" | "denied"; flagged: boolean };

/**
 * The header counts for the feed, kept current from the cards' local state. The server's counts ignore
 * the filter and the browser's decisions; this starts from them and adds each card's change since the
 * server last sent it (for example a deny that has not been revalidated yet).
 */
export function liveCounts(
  server: FeedView["counts"],
  source: readonly Counted[],
  local: readonly Counted[],
): { pending: number; flagged: number; denied: number } {
  const was = new Map(source.map((c) => [c.draftId, c]));
  let pending = server.pending;
  let flagged = server.flagged;
  let denied = server.deniedToday;
  for (const c of local) {
    const before = was.get(c.draftId);
    if (!before) continue;
    const dPending = Number(c.status === "pending") - Number(before.status === "pending");
    pending += dPending;
    if (c.flagged) flagged += dPending;
    denied += Number(c.status === "denied") - Number(before.status === "denied");
  }
  return { pending, flagged, denied };
}
