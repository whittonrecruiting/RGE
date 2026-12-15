import { and, asc, eq, inArray } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { agencySettings, companyDomains, contacts, mpcFacts, mpcs, postings, prospects } from "@/db/schema";
import { STRONG_FACT_STATUSES } from "@/lib/mpc/queries";
import { DEFAULT_SETTINGS, mergeOverDefaults } from "@/lib/settings-defaults";
import { currentVersion, guardContextFor, restrictedTerms, versionContent, versionParts, type DraftRow, type VersionRow } from "./draft-data";
import { NO_FIRST_NAME, NO_POSTING } from "./draft-prospect";
import { checkDraft } from "./guard";
import { advertisedSubject, firstNameOf, speculativeSubject } from "./render";

/**
 * The approve-time re-check: the pure draft guard run again on the stored version against the
 * data on file now (usable and confirmed facts, never-say and confidential terms, company domains,
 * the contact's first name, the prospect's research text, the agency's current pitch template and
 * the subject the role calls for). No model call. Not a "use server" module.
 */

export type RecheckResult = { ok: true } | { ok: false; problem: string };

const NO_VERSION = "This draft has no version to check.";

type MpcData = {
  headlineRole: string;
  location: string;
  facts: { id: string; text: string }[];
  restricted: string[];
};

/** Reads shared by many re-checks in one transaction (approve all): the template and per-MPC data. */
export type RecheckCache = { template?: string; mpcs: Map<string, MpcData> };

export const newRecheckCache = (): RecheckCache => ({ mpcs: new Map() });

async function pitchTemplate(tx: Tx, agencyId: string, cache: RecheckCache): Promise<string> {
  if (cache.template === undefined) {
    const [row] = await tx.select({ values: agencySettings.values }).from(agencySettings).where(eq(agencySettings.agencyId, agencyId));
    const values = row?.values && typeof row.values === "object" && !Array.isArray(row.values) ? (row.values as Record<string, unknown>) : {};
    cache.template = mergeOverDefaults(DEFAULT_SETTINGS, values).templates.pitch;
  }
  return cache.template;
}

async function mpcData(tx: Tx, mpcId: string, cache: RecheckCache): Promise<MpcData | undefined> {
  const hit = cache.mpcs.get(mpcId);
  if (hit) return hit;
  const [mpc] = await tx.select({ headlineRole: mpcs.headlineRole, location: mpcs.location }).from(mpcs).where(eq(mpcs.id, mpcId));
  if (!mpc) return undefined;
  const facts = await tx
    .select({ id: mpcFacts.id, text: mpcFacts.text })
    .from(mpcFacts)
    .where(and(eq(mpcFacts.mpcId, mpcId), inArray(mpcFacts.status, [...STRONG_FACT_STATUSES])))
    .orderBy(asc(mpcFacts.createdAt), asc(mpcFacts.id));
  const data: MpcData = {
    headlineRole: mpc.headlineRole ?? "",
    location: mpc.location ?? "",
    facts,
    restricted: await restrictedTerms(tx, mpcId),
  };
  cache.mpcs.set(mpcId, data);
  return data;
}

/**
 * Re-runs the draft guard on the draft's current version (or `version` when the caller already
 * read it). Returns the guard's first problem, or ok.
 */
export async function recheckDraft(
  tx: Tx,
  draft: DraftRow,
  opts: { version?: VersionRow; cache?: RecheckCache } = {},
): Promise<RecheckResult> {
  const cache = opts.cache ?? newRecheckCache();
  const v = opts.version ?? (await currentVersion(tx, draft));
  if (!v) return { ok: false, problem: NO_VERSION };
  const mpc = await mpcData(tx, draft.mpcId, cache);
  if (!mpc) return { ok: false, problem: NO_VERSION };
  const template = await pitchTemplate(tx, draft.agencyId, cache);

  const [contact] = draft.contactId ? await tx.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, draft.contactId)) : [];
  const firstName = firstNameOf(contact?.name ?? null);
  if (!firstName) return { ok: false, problem: NO_FIRST_NAME };
  const [prospect] = await tx
    .select({ whyCompany: prospects.whyCompany, whyPerson: prospects.whyPerson, postingId: prospects.postingId })
    .from(prospects)
    .where(eq(prospects.id, draft.prospectId));
  let subject = speculativeSubject(mpc.headlineRole);
  if (draft.kind === "advertised") {
    const [posting] = prospect?.postingId
      ? await tx.select({ title: postings.title }).from(postings).where(eq(postings.id, prospect.postingId))
      : [];
    if (!posting) return { ok: false, problem: NO_POSTING };
    subject = advertisedSubject(posting.title);
  }
  const domains = (
    await tx.select({ domain: companyDomains.domain }).from(companyDomains).where(eq(companyDomains.companyId, draft.companyId))
  ).map((r) => r.domain);

  const ctx = guardContextFor({
    template,
    firstName,
    location: mpc.location,
    headlineRole: mpc.headlineRole,
    kind: draft.kind,
    subject,
    facts: mpc.facts,
    restricted: mpc.restricted,
    companyDomains: domains,
    whyCompany: prospect?.whyCompany ?? "",
    whyPerson: prospect?.whyPerson ?? null,
  });
  const guard = checkDraft(versionContent(v), versionParts(v), ctx);
  return guard.ok ? { ok: true } : { ok: false, problem: guard.problems[0]! };
}
