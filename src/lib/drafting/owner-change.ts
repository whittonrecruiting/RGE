import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { approvalDecisions, draftVersions, drafts, prospects } from "@/db/schema";

/**
 * Moves an MPC's drafts to its new owner when the MPC changes hands (reassign, or the owner leaves
 * the team). Run in the same transaction that changes mpcs.owner_user_id. Not a "use server" module.
 *
 * A draft goes out from its owner's inbox, so pending and approved drafts go back to the queue and
 * are drafted again from the new owner's inbox; their prospects reopen. An approval ended this way
 * is recorded as an undo by the acting member (no ledger event, as for any undo). Queued, denied
 * and held drafts keep their state with the new owner.
 */
export async function moveMpcDrafts(
  tx: Tx,
  i: { agencyId: string; mpcIds: string[]; newOwnerUserId: string; actingUserId: string },
): Promise<void> {
  if (i.mpcIds.length === 0) return;
  const rows = await tx
    .select({
      id: drafts.id,
      status: drafts.status,
      prospectId: drafts.prospectId,
      approvedVersionId: drafts.approvedVersionId,
      currentVersionId: drafts.currentVersionId,
    })
    .from(drafts)
    .where(inArray(drafts.mpcId, i.mpcIds))
    .orderBy(drafts.id)
    .for("update");
  if (rows.length === 0) return;

  for (const d of rows.filter((r) => r.status === "approved")) {
    const versionId = d.approvedVersionId ?? d.currentVersionId;
    if (!versionId) continue;
    const [v] = await tx
      .select({ contentHash: draftVersions.contentHash })
      .from(draftVersions)
      .where(and(eq(draftVersions.id, versionId), eq(draftVersions.draftId, d.id)));
    if (!v) continue;
    await tx.insert(approvalDecisions).values({
      agencyId: i.agencyId,
      draftId: d.id,
      versionId,
      contentHash: v.contentHash,
      decision: "undo",
      auto: false,
      userId: i.actingUserId,
    });
  }

  const requeue = rows.filter((r) => r.status === "pending" || r.status === "approved");
  if (requeue.length > 0) {
    await tx
      .update(drafts)
      .set({
        status: "queued",
        approvedVersionId: null,
        autoApproved: false,
        decidedAt: null,
        decidedBy: null,
        attempts: 0,
        heldReason: null,
        leasedUntil: null,
        nextAttemptAt: null,
        updatedAt: new Date(),
      })
      .where(inArray(drafts.id, requeue.map((r) => r.id)));
    await tx
      .update(prospects)
      .set({ status: "open", updatedAt: new Date() })
      .where(and(inArray(prospects.id, requeue.map((r) => r.prospectId)), eq(prospects.status, "drafted")));
  }
  await tx
    .update(drafts)
    .set({ ownerUserId: i.newOwnerUserId, updatedAt: new Date() })
    .where(inArray(drafts.id, rows.map((r) => r.id)));
}
