import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "@/db/client";
import {
  approvalDecisions,
  companies,
  companyDomains,
  contacts,
  drafts,
  inboxes,
  mpcConsents,
  mpcFacts,
  mpcRestrictions,
  mpcSavedBullets,
  mpcs,
  postings,
  prospects,
} from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { MODELS, NO_USAGE, type AiUsage, type GenerateFn, type ModelId } from "@/lib/ai/models";
import { RESEARCH_COST_CEILING_USD, recordSystemAiUsage, recruiterMonthCostUsd, type AiPurpose } from "@/lib/ai/usage";
import { doNotContactMatch, suppressionFor } from "@/lib/ledger/checks";
import { domainOf } from "@/lib/ledger/normalize";
import { ownDomains, recordEvents } from "@/lib/ledger/record";
import { strongFactsMessage } from "@/lib/mpc/pitch-guard";
import { STRONG_FACT_STATUSES } from "@/lib/mpc/queries";
import { getSettings } from "@/lib/settings/get";
import { chooseBullets, composeParts, impliesHiring, type Position, type SavedBullet } from "./compose";
import { checkDraft, type GuardContext } from "./guard";
import { advertisedSubject, firstNameOf, renderDraft, speculativeSubject } from "./render";
import type { DraftContent, DraftKind, DraftParts } from "./types";
import { writeVersion } from "./versions";

export type DraftOutcome = "pending" | "approved" | "held" | "dismissed" | "waiting" | "retry";
export type DraftDeps = { generate: GenerateFn; now: () => Date; abortSignal?: AbortSignal };

export const NO_FIRST_NAME = "No first name for this contact.";
export const NO_CONTACT = "No contact email for this prospect.";
export const NO_POSTING = "The posting for this prospect is no longer on file.";
export const BULLETS_FAILED = "The drafted bullets did not pass the checks.";
export const IMPLIES_HIRING = "The email implies the company is hiring.";
export const needsFacts = (strong: number) => `Needs facts. ${strongFactsMessage(strong)}`;

type UsageRow = { purpose: AiPurpose; model: ModelId; usage: AiUsage };

/** Everything the compose step needs, loaded in one agency transaction. */
type Loaded = {
  ownerUserId: string;
  mpcId: string;
  kind: DraftKind;
  approvalMode: string | null;
  headlineRole: string;
  location: string;
  firstName: string;
  contactEmail: string;
  contactName: string | null;
  companyName: string;
  companyDomains: string[];
  postingTitle: string | null;
  whyCompany: string;
  whyPerson: string | null;
  facts: { id: string; text: string }[];
  saved: SavedBullet[];
  restricted: string[];
  flagCodes: string[];
  infoCodes: string[];
  inbox: { id: string; signatureHtml: string | null };
};

type LoadResult = { done: DraftOutcome } | { hold: string; flagCodes: string[]; infoCodes: string[] } | { loaded: Loaded };

/** What a draft that is no longer queued reports to the caller. */
function outcomeOf(status: string | undefined): DraftOutcome {
  if (status === undefined) return "dismissed";
  if (status === "approved") return "approved";
  if (status === "held") return "held";
  if (status === "queued") return "waiting";
  return "pending";
}

/** The prospect's codes with no_consent recomputed from the consent records on file now. */
function recomputeFlags(codes: string[], consentCount: number): string[] {
  const out = codes.filter((c) => c !== "no_consent");
  if (consentCount === 0) out.push("no_consent");
  return [...new Set(out)];
}

/** Dismisses the prospect (adding a code when given) and deletes its queued draft row. */
async function dismiss(tx: Tx, draftId: string, prospectId: string, code: string | null): Promise<void> {
  await tx
    .update(prospects)
    .set({
      status: "dismissed",
      codes: code ? sql`case when ${code} = any(${prospects.codes}) then ${prospects.codes} else array_append(${prospects.codes}, ${code}) end` : prospects.codes,
      updatedAt: new Date(),
    })
    .where(eq(prospects.id, prospectId));
  await tx.delete(drafts).where(and(eq(drafts.id, draftId), eq(drafts.status, "queued")));
}

async function load(agencyId: string, draftId: string, now: Date, timeZone: string): Promise<LoadResult> {
  return withAgency(agencyId, async (tx): Promise<LoadResult> => {
    const [draft] = await tx.select().from(drafts).where(eq(drafts.id, draftId));
    if (!draft || draft.status !== "queued") return { done: outcomeOf(draft?.status) };
    const [prospect] = await tx.select().from(prospects).where(eq(prospects.id, draft.prospectId));
    const [mpc] = await tx.select().from(mpcs).where(eq(mpcs.id, draft.mpcId));
    if (!prospect || !mpc) return { done: "dismissed" };

    // 1. MPC state.
    if (mpc.status === "paused" || mpc.status === "draft") return { done: "waiting" };
    if (mpc.status === "removed" || mpc.status === "placed" || prospect.status === "dismissed") {
      await dismiss(tx, draftId, prospect.id, null);
      return { done: "dismissed" };
    }

    const [contact] = prospect.contactId
      ? await tx.select().from(contacts).where(eq(contacts.id, prospect.contactId))
      : [];
    const [company] = await tx.select({ name: companies.name }).from(companies).where(eq(companies.id, prospect.companyId));
    const domains = (
      await tx.select({ domain: companyDomains.domain }).from(companyDomains).where(eq(companyDomains.companyId, prospect.companyId))
    ).map((r) => r.domain);

    // 2. Suppression and do-not-contact, checked again at draft time.
    if (contact && (await suppressionFor(tx, contact.email))) {
      await dismiss(tx, draftId, prospect.id, "suppressed");
      return { done: "dismissed" };
    }
    const targets = [...(contact ? [domainOf(contact.email)] : []), ...domains];
    for (const domain of targets.length ? targets : [null]) {
      if (await doNotContactMatch(tx, { domain, name: company?.name ?? null })) {
        await dismiss(tx, draftId, prospect.id, "do_not_contact");
        return { done: "dismissed" };
      }
    }

    // 3. Running cost.
    if ((await recruiterMonthCostUsd(tx, mpc.ownerUserId, now, timeZone)) >= RESEARCH_COST_CEILING_USD) return { done: "waiting" };

    const [consents] = await tx.select({ n: count() }).from(mpcConsents).where(eq(mpcConsents.mpcId, mpc.id));
    const flagCodes = recomputeFlags(prospect.codes, consents?.n ?? 0);
    const infoCodes = prospect.infos;

    // 4. Holds that no model call can fix.
    if (!contact) return { hold: NO_CONTACT, flagCodes, infoCodes };
    const firstName = firstNameOf(contact.name);
    if (!firstName) return { hold: NO_FIRST_NAME, flagCodes, infoCodes };
    const facts = await tx
      .select({ id: mpcFacts.id, text: mpcFacts.text })
      .from(mpcFacts)
      .where(and(eq(mpcFacts.mpcId, mpc.id), inArray(mpcFacts.status, [...STRONG_FACT_STATUSES])))
      .orderBy(asc(mpcFacts.createdAt), asc(mpcFacts.id));
    if (facts.length < 3) return { hold: needsFacts(facts.length), flagCodes, infoCodes };
    let postingTitle: string | null = null;
    if (draft.kind === "advertised") {
      const [posting] = prospect.postingId
        ? await tx.select({ title: postings.title }).from(postings).where(eq(postings.id, prospect.postingId))
        : [];
      if (!posting) return { hold: NO_POSTING, flagCodes, infoCodes };
      postingTitle = posting.title;
    }

    // 5. The sending inbox: the owner's primary connected inbox, else their oldest connected one.
    const [inbox] = await tx
      .select({ id: inboxes.id, signatureHtml: inboxes.signatureHtml })
      .from(inboxes)
      .where(and(eq(inboxes.userId, mpc.ownerUserId), eq(inboxes.status, "connected")))
      .orderBy(desc(inboxes.isPrimary), asc(inboxes.createdAt), asc(inboxes.id))
      .limit(1);
    if (!inbox) return { done: "waiting" };

    const saved = (
      await tx
        .select({ position: mpcSavedBullets.position, factId: mpcSavedBullets.factId, text: mpcSavedBullets.text })
        .from(mpcSavedBullets)
        .where(eq(mpcSavedBullets.mpcId, mpc.id))
    ).map((s) => ({ ...s, position: s.position as Position }));
    const restricted = (
      await tx
        .select({ value: mpcRestrictions.value })
        .from(mpcRestrictions)
        .where(and(eq(mpcRestrictions.mpcId, mpc.id), inArray(mpcRestrictions.kind, ["never_say", "confidential"])))
    ).map((r) => r.value);

    return {
      loaded: {
        ownerUserId: mpc.ownerUserId,
        mpcId: mpc.id,
        kind: draft.kind,
        approvalMode: mpc.approvalMode,
        headlineRole: mpc.headlineRole!,
        location: mpc.location!,
        firstName,
        contactEmail: contact.email,
        contactName: contact.name,
        companyName: company?.name ?? "",
        companyDomains: domains,
        postingTitle,
        whyCompany: prospect.whyCompany,
        whyPerson: prospect.whyPerson,
        facts,
        saved,
        restricted,
        flagCodes,
        infoCodes,
        inbox,
      },
    };
  });
}

async function recordUsage(tx: Tx, agencyId: string, userId: string, usages: UsageRow[]): Promise<void> {
  for (const u of usages) await recordSystemAiUsage(tx, { agencyId, userId, ...u });
}

/** Locks the draft and returns it only while it is still queued. */
async function lockQueued(tx: Tx, draftId: string) {
  const [d] = await tx.select().from(drafts).where(eq(drafts.id, draftId)).for("update");
  return d;
}

async function hold(
  agencyId: string,
  draftId: string,
  reason: string,
  flags: { flagCodes: string[]; infoCodes: string[] },
  usage: { userId: string; rows: UsageRow[] } | null,
): Promise<DraftOutcome> {
  return withAgency(agencyId, async (tx) => {
    if (usage) await recordUsage(tx, agencyId, usage.userId, usage.rows);
    const d = await lockQueued(tx, draftId);
    if (!d || d.status !== "queued") return outcomeOf(d?.status);
    await tx
      .update(drafts)
      .set({
        status: "held",
        heldReason: reason,
        flagged: flags.flagCodes.length > 0,
        flagCodes: flags.flagCodes,
        infoCodes: flags.infoCodes,
        leasedUntil: null,
        updatedAt: new Date(),
      })
      .where(eq(drafts.id, draftId));
    return "held";
  });
}

type Attempt = { ok: true; content: DraftContent; parts: DraftParts } | { ok: false; problem: string };

/**
 * Drafts one queued prospect: loads and re-checks it, composes with the model outside any
 * transaction, runs the full draft guard (and, for speculative drafts, the hiring check), then
 * writes the result in one transaction that does nothing if the draft is no longer queued.
 * Returns "waiting" for a paused MPC, the cost ceiling, a missing postal address or inbox (the
 * draft stays queued), and "retry" when a model call failed.
 */
export async function draftProspect(agencyId: string, draftId: string, deps: DraftDeps): Promise<DraftOutcome> {
  const now = deps.now();
  const settings = await getSettings(agencyId);
  const r = await load(agencyId, draftId, now, settings.timeZone);
  if ("done" in r) return r.done;
  if ("hold" in r) return hold(agencyId, draftId, r.hold, r, null);
  const L = r.loaded;

  // Agency settings the feed explains; nothing is drafted until they are fixed.
  const postalAddress = settings.postalAddress?.trim() ?? "";
  const template = settings.templates.pitch;
  if (postalAddress === "" || (template.match(/\[bullet\]/g) ?? []).length !== 3) return "waiting";

  const subject =
    L.kind === "advertised" ? advertisedSubject(L.postingTitle ?? "") : speculativeSubject(L.headlineRole);
  const factMap = new Map(L.facts.map((f) => [f.id, f.text]));
  const ctx: GuardContext = {
    template,
    firstName: L.firstName,
    location: L.location,
    roleType: L.headlineRole,
    kind: L.kind,
    expectedSubject: subject,
    facts: factMap,
    restricted: L.restricted,
    companyDomains: L.companyDomains,
    forbiddenText: [L.whyCompany, L.whyPerson ?? ""],
  };

  // The subject is fixed by the posting title or the headline role, so a subject that fails the
  // guard fails every attempt: hold it without a paid call.
  const probe = checkDraft(
    { inboxId: L.inbox.id, toEmail: L.contactEmail, subject, body: "", signatureHtml: null, postalAddress, optOut: settings.templates.optOut },
    { background: "", bullets: [] },
    ctx,
  );
  const subjectProblem = probe.ok ? undefined : probe.problems.find((p) => /\bsubject\b/.test(p));
  if (subjectProblem) return hold(agencyId, draftId, subjectProblem, L, null);

  const usages: UsageRow[] = [];
  const metered = async <T>(purpose: AiPurpose, model: ModelId, fn: (onUsage: (u: AiUsage) => void) => Promise<T>): Promise<T> => {
    let usage: AiUsage = NO_USAGE;
    try {
      return await fn((u) => (usage = u));
    } finally {
      usages.push({ purpose, model, usage });
    }
  };

  const attempt = async (useSaved: boolean): Promise<Attempt> => {
    const { kept, open } = useSaved ? chooseBullets(L.saved, factMap, L.restricted) : { kept: new Map(), open: [1, 2, 3] as Position[] };
    const parts = await metered("drafting", MODELS.draft, (onUsage) =>
      composeParts(
        {
          headlineRole: L.headlineRole,
          location: L.location,
          kind: L.kind,
          // Only the title. Salary and other posting fields never reach the model.
          postingTitle: L.kind === "advertised" ? L.postingTitle : null,
          whyCompany: L.whyCompany,
          kept,
          open,
          facts: L.facts,
          restricted: L.restricted,
        },
        { generate: deps.generate, onUsage, abortSignal: deps.abortSignal },
      ),
    );
    if (!parts) return { ok: false, problem: BULLETS_FAILED };
    const rendered = renderDraft({
      template,
      kind: L.kind,
      subjectSource: L.kind === "advertised" ? (L.postingTitle ?? "") : L.headlineRole,
      firstName: L.firstName,
      location: L.location,
      roleType: L.headlineRole,
      background: parts.background,
      bullets: parts.bullets.map((b) => b.text),
      inboxId: L.inbox.id,
      toEmail: L.contactEmail,
      signatureHtml: L.inbox.signatureHtml,
      postalAddress,
      optOut: settings.templates.optOut,
    });
    if (!rendered.ok) return { ok: false, problem: rendered.error };
    const guard = checkDraft(rendered.content, parts, ctx);
    if (!guard.ok) return { ok: false, problem: guard.problems[0]! };
    if (L.kind === "speculative") {
      const c = rendered.content;
      const implies = await metered("draft_check", MODELS.bulk, (onUsage) =>
        impliesHiring(c.subject, c.body, { generate: deps.generate, onUsage, abortSignal: deps.abortSignal }),
      );
      if (implies) return { ok: false, problem: IMPLIES_HIRING };
    }
    return { ok: true, content: rendered.content, parts };
  };

  let result: Attempt;
  try {
    result = await attempt(true);
    // One regeneration, with every saved bullet opened.
    if (!result.ok) result = await attempt(false);
  } catch (err) {
    // Reason only, never the facts or the model output. The draft stays queued for a retry.
    console.error("Drafting failed:", err instanceof Error ? err.message : "unknown error");
    await withAgency(agencyId, (tx) => recordUsage(tx, agencyId, L.ownerUserId, usages));
    return "retry";
  }

  if (!result.ok) {
    return hold(agencyId, draftId, result.problem, L, { userId: L.ownerUserId, rows: usages });
  }
  const passed = result;
  const flagged = L.flagCodes.length > 0;
  const auto = (L.approvalMode ?? settings.approvalMode) === "auto" && !flagged;

  return withAgency(agencyId, async (tx): Promise<DraftOutcome> => {
    await recordUsage(tx, agencyId, L.ownerUserId, usages);
    const d = await lockQueued(tx, draftId);
    if (!d || d.status !== "queued") return outcomeOf(d?.status);

    const { versionId, hash } = await writeVersion(tx, draftId, passed.content, passed.parts, "drafting", null);
    await tx
      .update(drafts)
      .set({
        status: "pending",
        heldReason: null,
        flagged,
        flagCodes: L.flagCodes,
        infoCodes: L.infoCodes,
        leasedUntil: null,
        updatedAt: new Date(),
      })
      .where(eq(drafts.id, draftId));
    await tx.update(prospects).set({ status: "drafted", updatedAt: new Date() }).where(eq(prospects.id, d.prospectId));

    const own = await ownDomains(tx);
    const base = {
      email: passed.content.toEmail,
      name: L.contactName,
      companyName: L.companyName || null,
      occurredAt: now,
      source: "rge" as const,
      inboxId: L.inbox.id,
      userId: L.ownerUserId,
      mpcId: L.mpcId,
    };
    await recordEvents(tx, agencyId, [{ ...base, type: "drafted", dedupeKey: `draft:${draftId}:drafted` }], { ownDomains: own });

    if (!auto) return "pending";
    const [decision] = await tx
      .insert(approvalDecisions)
      .values({ agencyId, draftId, versionId, contentHash: hash, decision: "approve", auto: true, userId: L.ownerUserId })
      .returning({ id: approvalDecisions.id });
    await tx
      .update(drafts)
      .set({
        status: "approved",
        approvedVersionId: versionId,
        autoApproved: true,
        decidedAt: now,
        decidedBy: L.ownerUserId,
        updatedAt: new Date(),
      })
      .where(eq(drafts.id, draftId));
    await recordEvents(
      tx,
      agencyId,
      [{ ...base, type: "approved", dedupeKey: `draft:${draftId}:approved:${decision!.id}`, note: "auto" }],
      { ownDomains: own },
    );
    return "approved";
  });
}
