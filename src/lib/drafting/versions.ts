import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { draftVersions, drafts } from "@/db/schema";
import { contentHash } from "./content";
import type { DraftContent, DraftParts } from "./types";

/**
 * Inserts the draft's next version (insert-only rows) and makes it current. An approved draft goes
 * back to pending with its approval cleared: an approval covers one exact version. tx must come
 * from withAgency; the draft row is locked for the rest of the transaction.
 */
export async function writeVersion(
  tx: Tx,
  draftId: string,
  content: DraftContent,
  parts: DraftParts,
  source: "drafting" | "ask_rge",
  createdBy: string | null,
): Promise<{ versionId: string; hash: string }> {
  const [draft] = await tx
    .select({ agencyId: drafts.agencyId, status: drafts.status })
    .from(drafts)
    .where(eq(drafts.id, draftId))
    .for("update");
  if (!draft) throw new Error("writeVersion: draft not found");
  const [last] = await tx
    .select({ n: sql<number>`coalesce(max(${draftVersions.number}), 0)`.mapWith(Number) })
    .from(draftVersions)
    .where(eq(draftVersions.draftId, draftId));
  const hash = contentHash(content);
  const [row] = await tx
    .insert(draftVersions)
    .values({
      agencyId: draft.agencyId,
      draftId,
      number: (last?.n ?? 0) + 1,
      inboxId: content.inboxId,
      toEmail: content.toEmail,
      subject: content.subject,
      body: content.body,
      signatureHtml: content.signatureHtml,
      postalAddress: content.postalAddress,
      optOut: content.optOut,
      background: parts.background,
      bullets: parts.bullets.map((b) => ({ factId: b.factId, text: b.text })),
      contentHash: hash,
      source,
      createdBy,
    })
    .returning({ id: draftVersions.id });
  const reset = draft.status === "approved" ? { status: "pending" as const, approvedVersionId: null, autoApproved: false } : {};
  await tx
    .update(drafts)
    .set({ currentVersionId: row!.id, ...reset, updatedAt: new Date() })
    .where(eq(drafts.id, draftId));
  return { versionId: row!.id, hash };
}

/**
 * The approved email content, or null. Returned only while the draft is approved, the approved
 * version is the current one, and the stored hash equals the hash recomputed from the stored
 * content. Plan 5 calls this before every send.
 */
export async function approvedContent(tx: Tx, draftId: string): Promise<DraftContent | null> {
  const [draft] = await tx
    .select({ status: drafts.status, currentVersionId: drafts.currentVersionId, approvedVersionId: drafts.approvedVersionId })
    .from(drafts)
    .where(eq(drafts.id, draftId));
  if (!draft || draft.status !== "approved" || !draft.approvedVersionId || draft.approvedVersionId !== draft.currentVersionId) {
    return null;
  }
  const [v] = await tx
    .select()
    .from(draftVersions)
    .where(and(eq(draftVersions.id, draft.approvedVersionId), eq(draftVersions.draftId, draftId)));
  if (!v) return null;
  const content: DraftContent = {
    inboxId: v.inboxId,
    toEmail: v.toEmail,
    subject: v.subject,
    body: v.body,
    signatureHtml: v.signatureHtml,
    postalAddress: v.postalAddress,
    optOut: v.optOut,
  };
  return contentHash(content) === v.contentHash ? content : null;
}
