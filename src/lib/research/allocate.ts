import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { inboxes, memberships } from "@/db/schema";
import type { Settings } from "@/lib/settings-defaults";

export const PER_MPC_TARGET = 10;

export type AllocMpc = { mpcId: string; ownerUserId: string; overlapPriority: number; createdAt: Date };

/** Higher overlapPriority first, then the older MPC, then id so the order is always total. */
function byPriority(a: AllocMpc, b: AllocMpc): number {
  if (a.overlapPriority !== b.overlapPriority) return b.overlapPriority - a.overlapPriority;
  const dt = a.createdAt.getTime() - b.createdAt.getTime();
  if (dt !== 0) return dt;
  return a.mpcId < b.mpcId ? -1 : a.mpcId > b.mpcId ? 1 : 0;
}

/**
 * Prospects to research per MPC today. Each owner's capacity is shared only among that owner's
 * MPCs, round-robin (one each, then a second each, ...) up to perMpcTarget each.
 */
export function allocate(
  mpcs: AllocMpc[],
  capacityByOwner: Map<string, number>,
  perMpcTarget: number = PER_MPC_TARGET,
): Map<string, number> {
  const out = new Map<string, number>();
  const byOwner = new Map<string, AllocMpc[]>();
  for (const m of mpcs) {
    out.set(m.mpcId, 0);
    const list = byOwner.get(m.ownerUserId) ?? [];
    list.push(m);
    byOwner.set(m.ownerUserId, list);
  }
  for (const [owner, list] of byOwner) {
    let remaining = Math.max(0, Math.floor(capacityByOwner.get(owner) ?? 0));
    const ordered = [...list].sort(byPriority);
    for (let round = 0; round < perMpcTarget && remaining > 0; round++) {
      for (const m of ordered) {
        if (remaining <= 0) break;
        out.set(m.mpcId, (out.get(m.mpcId) ?? 0) + 1);
        remaining--;
      }
    }
  }
  return out;
}

/** The MPC that keeps each company when several list it in one run. Keys are lowercase domains. */
export function assignOverlaps(
  listings: { mpcId: string; domain: string }[],
  mpcs: AllocMpc[],
): Map<string, string> {
  const rank = new Map<string, number>();
  [...mpcs].sort(byPriority).forEach((m, i) => rank.set(m.mpcId, i));
  const winners = new Map<string, string>();
  for (const l of listings) {
    const domain = l.domain.trim().toLowerCase();
    const current = winners.get(domain);
    const mine = rank.get(l.mpcId) ?? Number.MAX_SAFE_INTEGER;
    if (current === undefined || mine < (rank.get(current) ?? Number.MAX_SAFE_INTEGER)) {
      winners.set(domain, l.mpcId);
    }
  }
  return winners;
}

/**
 * Daily capacity per member: connected inboxes times the new-pitch cap per inbox. Only active
 * members count. Run inside withAgency so the agency filter is applied by row-level security.
 */
export async function capacityByOwner(tx: Tx, settings: Settings): Promise<Map<string, number>> {
  const rows = await tx
    .select({ userId: inboxes.userId, n: sql<number>`count(*)::int` })
    .from(inboxes)
    .innerJoin(memberships, and(eq(memberships.agencyId, inboxes.agencyId), eq(memberships.userId, inboxes.userId)))
    .where(and(eq(inboxes.status, "connected"), eq(memberships.status, "active")))
    .groupBy(inboxes.userId);
  return new Map(rows.map((r) => [r.userId, r.n * settings.newPitchCapPerInbox]));
}
