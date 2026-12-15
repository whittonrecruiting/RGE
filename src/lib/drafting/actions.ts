"use server";

import { and, asc, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { Tx } from "@/db/client";
import { approvalDecisions, companies, contacts, draftVersions, drafts, mpcs, prospects } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { requireMember, type Member } from "@/lib/auth";
import { ownDomains, recordEvents } from "@/lib/ledger/record";
import { isUuid } from "@/lib/mpc/queries";
import { can } from "@/lib/permissions";
import { APPROVAL_AUTO_WARNING } from "@/lib/settings-defaults";
import { contentHash } from "./content";
import { currentVersion, lockDraft, versionContent, type DraftRow, type VersionRow } from "./draft-data";
import { newRecheckCache, recheckDraft, type RecheckCache } from "./recheck";
import { AUTO_OWNER_ONLY, DECISION_LIMIT, DRAFT_CHANGED, DRAFT_NOT_FOUND, MPC_INACTIVE, NOT_DRAFT_OWNER, NOT_WAITING } from "./types";

export type DecisionResult = { ok: true } | { ok: false; error: string };

const NOT_FOUND = DRAFT_NOT_FOUND;
const NOT_YOURS = NOT_DRAFT_OWNER;
const NOTHING_TO_UNDO = "There is no decision to undo on this draft.";
const NOT_HELD = "This draft is not held.";
const TOO_MANY = `Choose at most ${DECISION_LIMIT} drafts at a time.`;
const CONFIRM_DENY_ALL = "Confirm to deny these drafts.";
const MPC_NOT_FOUND = "MPC not found.";
const MPC_NOT_YOURS = "You can only edit your own MPCs.";
const BAD_MODE = "Choose manual or auto approval.";

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** True when the stored hash still matches the stored content and equals the hash the client saw. */
function unchanged(v: VersionRow | undefined, hash: string): v is VersionRow {
  return !!v && typeof hash === "string" && contentHash(versionContent(v)) === v.contentHash && v.contentHash === hash;
}

type Ctx = { member: Member; now: Date; own: string[] | null };

/** A removed or placed MPC's drafts are never approved. */
const inactive = (status: string | undefined) => status === undefined || status === "removed" || status === "placed";

/** The statuses of the given MPCs, by id. */
async function mpcStatuses(tx: Tx, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await tx.select({ id: mpcs.id, status: mpcs.status }).from(mpcs).where(inArray(mpcs.id, unique));
  return new Map(rows.map((r) => [r.id, r.status]));
}

/**
 * The approve-time re-check (the draft guard against the data on file now). A draft that fails
 * is held with the guard's first problem and never approved. Returns that problem, or null.
 */
async function recheckOrHold(tx: Tx, d: DraftRow, v: VersionRow, cache: RecheckCache): Promise<string | null> {
  const r = await recheckDraft(tx, d, { version: v, cache });
  if (r.ok) return null;
  await tx
    .update(drafts)
    .set({
      status: "held",
      heldReason: r.problem,
      approvedVersionId: null,
      autoApproved: false,
      leasedUntil: null,
      nextAttemptAt: null,
      updatedAt: new Date(),
    })
    .where(eq(drafts.id, d.id));
  // A held draft's prospect is open, as drafting's own holds leave it, so Retry redrafts it.
  await reopenProspect(tx, d.prospectId);
  return r.problem;
}

/** Sets a prospect marked drafted back to open (a held or requeued draft is drafted again from it). */
async function reopenProspect(tx: Tx, prospectId: string): Promise<void> {
  await tx
    .update(prospects)
    .set({ status: "open", updatedAt: new Date() })
    .where(and(eq(prospects.id, prospectId), eq(prospects.status, "drafted")));
}

/** Writes the decision row, updates the draft, and records the ledger event for approve and deny. */
async function applyDecision(tx: Tx, ctx: Ctx, d: DraftRow, v: VersionRow, decision: "approve" | "deny" | "undo"): Promise<void> {
  const { member, now } = ctx;
  const [row] = await tx
    .insert(approvalDecisions)
    .values({ agencyId: member.agencyId, draftId: d.id, versionId: v.id, contentHash: v.contentHash, decision, auto: false, userId: member.userId })
    .returning({ id: approvalDecisions.id });

  const set =
    decision === "approve"
      ? { status: "approved" as const, approvedVersionId: v.id, autoApproved: false, decidedAt: now, decidedBy: member.userId }
      : decision === "deny"
        ? { status: "denied" as const, approvedVersionId: null, autoApproved: false, decidedAt: now, decidedBy: member.userId }
        : { status: "pending" as const, approvedVersionId: null, autoApproved: false, decidedAt: null, decidedBy: null };
  await tx
    .update(drafts)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(drafts.id, d.id));

  // Undo has no ledger type (plan call 12): its record is the approval_decisions row.
  if (decision === "undo") return;
  const [contact] = d.contactId ? await tx.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, d.contactId)) : [];
  const [company] = await tx.select({ name: companies.name }).from(companies).where(eq(companies.id, d.companyId));
  ctx.own ??= await ownDomains(tx);
  await recordEvents(
    tx,
    member.agencyId,
    [
      {
        type: decision === "approve" ? "approved" : "denied",
        email: v.toEmail,
        name: contact?.name ?? null,
        companyName: company?.name ?? null,
        occurredAt: now,
        source: "rge",
        dedupeKey: `decision:${row!.id}`,
        inboxId: v.inboxId,
        userId: member.userId,
        mpcId: d.mpcId,
      },
    ],
    { ownDomains: ctx.own },
  );
}

/** Runs one decision on one draft owned by the member, inside one agency transaction. */
async function decideOne(
  draftId: string,
  run: (tx: Tx, ctx: Ctx, d: DraftRow) => Promise<DecisionResult>,
): Promise<DecisionResult> {
  const member = await requireMember();
  if (!isUuid(draftId)) return fail(NOT_FOUND);
  const result = await withAgency(member.agencyId, async (tx): Promise<DecisionResult> => {
    const d = await lockDraft(tx, draftId);
    if (!d) return fail(NOT_FOUND);
    if (!can(member, "draft.decide", { ownerUserId: d.ownerUserId })) return fail(NOT_YOURS);
    return run(tx, { member, now: new Date(), own: null }, d);
  });
  revalidatePath("/approvals");
  return result;
}

/**
 * Approves the exact version the recruiter reviewed. Refused unless the draft is pending, the
 * member owns its MPC, and the current version's stored hash equals both the hash recomputed from
 * its stored content and the hash the client sent. Flagged drafts are allowed here. Refused for a
 * removed or placed MPC. The draft guard runs again against the data on file now; a draft that
 * fails it is held with the guard's first problem, which is also the refusal.
 */
export async function approveDraft(draftId: string, hash: string): Promise<DecisionResult> {
  return decideOne(draftId, async (tx, ctx, d) => {
    if (d.status !== "pending") return fail(NOT_WAITING);
    if (inactive((await mpcStatuses(tx, [d.mpcId])).get(d.mpcId))) return fail(MPC_INACTIVE);
    const v = await currentVersion(tx, d);
    if (!unchanged(v, hash)) return fail(DRAFT_CHANGED);
    const problem = await recheckOrHold(tx, d, v, newRecheckCache());
    if (problem) return fail(problem);
    await applyDecision(tx, ctx, d, v, "approve");
    return { ok: true };
  });
}

/** Denies a pending or approved draft. */
export async function denyDraft(draftId: string): Promise<DecisionResult> {
  return decideOne(draftId, async (tx, ctx, d) => {
    if (d.status !== "pending" && d.status !== "approved") return fail(NOT_WAITING);
    const v = await currentVersion(tx, d);
    if (!v) return fail(NOT_WAITING);
    await applyDecision(tx, ctx, d, v, "deny");
    return { ok: true };
  });
}

/** Returns an approved or denied draft to pending and records an undo decision (no ledger event). */
export async function undoDecision(draftId: string): Promise<DecisionResult> {
  return decideOne(draftId, async (tx, ctx, d) => {
    if (d.status !== "approved" && d.status !== "denied") return fail(NOTHING_TO_UNDO);
    const v = await currentVersion(tx, d);
    if (!v) return fail(NOTHING_TO_UNDO);
    await applyDecision(tx, ctx, d, v, "undo");
    return { ok: true };
  });
}

/** Sends a held draft back to the drafting queue for a fresh pair of attempts. Owner only. */
export async function retryHeld(draftId: string): Promise<DecisionResult> {
  return decideOne(draftId, async (tx, _ctx, d) => {
    if (d.status !== "held") return fail(NOT_HELD);
    await tx
      .update(drafts)
      .set({ status: "queued", attempts: 0, heldReason: null, leasedUntil: null, nextAttemptAt: null, updatedAt: new Date() })
      .where(eq(drafts.id, d.id));
    await reopenProspect(tx, d.prospectId);
    return { ok: true };
  });
}

/** Locks the listed drafts in id order (a stable lock order across concurrent bulk calls). */
async function lockMany(tx: Tx, ids: string[]): Promise<Map<string, DraftRow>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.select().from(drafts).where(inArray(drafts.id, ids)).orderBy(asc(drafts.id)).for("update");
  return new Map(rows.map((r) => [r.id, r]));
}

async function versionsOf(tx: Tx, rows: DraftRow[]): Promise<Map<string, VersionRow>> {
  const ids = rows.map((r) => r.currentVersionId).filter((id): id is string => !!id);
  if (ids.length === 0) return new Map();
  const vs = await tx.select().from(draftVersions).where(inArray(draftVersions.id, ids));
  return new Map(vs.map((v) => [v.id, v]));
}

/**
 * Approves the listed drafts that are pending, clean (not flagged), owned by the member, on an MPC
 * that is not removed or placed, unchanged since the list was shown, and still passing the draft
 * guard (a draft that fails it is held). Every other item, including duplicates and unknown ids,
 * counts as skipped. One transaction; at most 200 items.
 */
export async function approveAll(
  items: { draftId: string; hash: string }[],
): Promise<{ ok: true; approved: number; skipped: number } | { ok: false; error: string }> {
  const member = await requireMember();
  if (!Array.isArray(items)) return fail("Nothing to approve.");
  if (items.length > DECISION_LIMIT) return fail(TOO_MANY);
  const ids = [...new Set(items.map((i) => i?.draftId).filter(isUuid))].sort();
  const approved = await withAgency(member.agencyId, async (tx) => {
    const locked = await lockMany(tx, ids);
    const versions = await versionsOf(tx, [...locked.values()]);
    const statuses = await mpcStatuses(tx, [...locked.values()].map((d) => d.mpcId));
    const cache = newRecheckCache();
    const ctx: Ctx = { member, now: new Date(), own: null };
    let n = 0;
    for (const item of items) {
      const d = isUuid(item?.draftId) ? locked.get(item.draftId) : undefined;
      if (!d || d.status !== "pending" || d.flagged) continue;
      if (!can(member, "draft.decide", { ownerUserId: d.ownerUserId })) continue;
      if (inactive(statuses.get(d.mpcId))) continue;
      const v = d.currentVersionId ? versions.get(d.currentVersionId) : undefined;
      if (!unchanged(v, item.hash)) continue;
      if (await recheckOrHold(tx, d, v, cache)) {
        locked.set(d.id, { ...d, status: "held" });
        continue;
      }
      await applyDecision(tx, ctx, d, v, "approve");
      locked.set(d.id, { ...d, status: "approved" });
      n++;
    }
    return n;
  });
  revalidatePath("/approvals");
  return { ok: true, approved, skipped: items.length - approved };
}

/**
 * Denies the listed drafts that are pending and owned by the member, flagged or not. Requires an
 * explicit confirm. Everything else counts as skipped. One transaction; at most 200 ids.
 */
export async function denyAll(
  draftIds: string[],
  confirmed: true,
): Promise<{ ok: true; denied: number; skipped: number } | { ok: false; error: string }> {
  const member = await requireMember();
  if (confirmed !== true) return fail(CONFIRM_DENY_ALL);
  if (!Array.isArray(draftIds)) return fail("Nothing to deny.");
  if (draftIds.length > DECISION_LIMIT) return fail(TOO_MANY);
  const ids = [...new Set(draftIds.filter(isUuid))].sort();
  const denied = await withAgency(member.agencyId, async (tx) => {
    const locked = await lockMany(tx, ids);
    const versions = await versionsOf(tx, [...locked.values()]);
    const ctx: Ctx = { member, now: new Date(), own: null };
    let n = 0;
    for (const id of draftIds) {
      const d = isUuid(id) ? locked.get(id) : undefined;
      if (!d || d.status !== "pending") continue;
      if (!can(member, "draft.decide", { ownerUserId: d.ownerUserId })) continue;
      const v = d.currentVersionId ? versions.get(d.currentVersionId) : undefined;
      if (!v) continue;
      await applyDecision(tx, ctx, d, v, "deny");
      locked.set(d.id, { ...d, status: "denied" });
      n++;
    }
    return n;
  });
  revalidatePath("/approvals");
  return { ok: true, denied, skipped: draftIds.length - denied };
}

/**
 * Sets an MPC's approval mode: "manual", "auto", or null to follow the agency setting. Uses
 * mpc.edit. Only the MPC's owner may turn on auto (draft.decide): the warning is theirs to accept,
 * because the email goes out from their inbox. Setting auto requires confirmed === true; otherwise
 * the error is the warning text the recruiter must confirm.
 */
export async function setMpcApprovalMode(
  mpcId: string,
  mode: "manual" | "auto" | null,
  confirmed: boolean,
): Promise<DecisionResult> {
  const member = await requireMember();
  if (mode !== null && mode !== "manual" && mode !== "auto") return fail(BAD_MODE);
  if (!isUuid(mpcId)) return fail(MPC_NOT_FOUND);
  const result = await withAgency(member.agencyId, async (tx): Promise<DecisionResult> => {
    const [mpc] = await tx.select({ ownerUserId: mpcs.ownerUserId }).from(mpcs).where(eq(mpcs.id, mpcId)).for("update");
    if (!mpc) return fail(MPC_NOT_FOUND);
    if (!can(member, "mpc.edit", { ownerUserId: mpc.ownerUserId })) return fail(MPC_NOT_YOURS);
    if (mode === "auto" && !can(member, "draft.decide", { ownerUserId: mpc.ownerUserId })) return fail(AUTO_OWNER_ONLY);
    if (mode === "auto" && confirmed !== true) return fail(APPROVAL_AUTO_WARNING);
    await tx.update(mpcs).set({ approvalMode: mode, updatedAt: new Date() }).where(eq(mpcs.id, mpcId));
    return { ok: true };
  });
  revalidatePath("/approvals");
  revalidatePath(`/mpcs/${mpcId}`);
  return result;
}
