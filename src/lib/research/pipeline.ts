import { and, count, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Tx } from "@/db/client";
import {
  companies,
  contacts,
  firmUniverse,
  ledgerEvents,
  mpcConsents,
  mpcRestrictions,
  mpcs,
  prospects,
  providerUsage,
  researchCandidates,
  researchRunMpcs,
  researchRuns,
} from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { MODELS, NO_USAGE, type AiUsage, type GenerateFn, type ModelId } from "@/lib/ai/models";
import { recordSystemAiUsage, recruiterMonthCostUsd, RESEARCH_COST_CEILING_USD } from "@/lib/ai/usage";
import { ApolloError, type ApolloApi } from "@/lib/apollo/client";
import { APOLLO_PROVIDER, loadApolloKey, markApolloFailing } from "@/lib/apollo/connection";
import { companyActivity, doNotContactMatch, lastContactAt, suppressionFor } from "@/lib/ledger/checks";
import { domainMatches, domainOf, isFreemail, normalizeCompanyName, normalizeDomain } from "@/lib/ledger/normalize";
import { ensureCompany, ownDomains, recordEvents } from "@/lib/ledger/record";
import { getSettings } from "@/lib/settings/get";
import type { Settings } from "@/lib/settings-defaults";
import { findDecisionMaker, lookupEmail, type DecisionMakerResult, type EmailLookup } from "./contact";
import { profileFrom, type DiscoveredCompany } from "./discover";
import { logStep, type LogStepName } from "./log";
import { checkPosting, upsertPosting } from "./postings";
import { classify, decisionMakerScore, hardFilter, isPostingStale, payScore, repeatFlags, tierScore, type FilterMpc } from "./rules";
import { segmentsFor } from "./segments";
import type { Bucket, DropCode, EmailTier, FlagCode, InfoCode, NeedsCode, Score } from "./types";

export type PipelineDeps = { apollo: ApolloApi; generate: GenerateFn; fetchImpl: typeof fetch; now: () => Date };

/** Drop codes that reject a company in a segment for every MPC. Other drops leave it considered. */
export const UNIVERSE_REJECT_CODES: DropCode[] = ["do_not_contact", "recruiting_firm", "existing_client", "location"];

const DAY_MS = 86_400_000;
const FAILING_REASON = "Apollo rejected the key. Check it in Settings.";
const CREDITS_REASON = "Apollo credits are used up";

/** Checkpoints saved on research_candidates.state. Each external result lands here before the next step runs. */
type State = {
  companyId?: string;
  checks?: {
    drops: DropCode[];
    infos: InfoCode[];
    priorPitches: number;
    sentPersonIds: string[];
    sentEmails: string[];
  };
  posting?: {
    postingId: string;
    confirmed: boolean;
    stale: boolean;
    newPosting: boolean;
    salaryMax: number | null;
  };
  dm?: DecisionMakerResult;
  /** Saved right after the paid match. T5 (agency mail) is decided later, in the result transaction. */
  email?: EmailLookup;
  /** True while this candidate holds one of the run MPC's target slots (counted in research_run_mpcs.found). */
  reserved?: boolean;
};

type Context = NonNullable<Awaited<ReturnType<typeof loadContext>>>;

type Outcome = {
  drops?: DropCode[];
  needs?: NeedsCode[];
  flags?: FlagCode[];
  infos?: InfoCode[];
  /** Skips the score for drops made before any research. */
  scored?: boolean;
};

type Recorded = { step: LogStepName; input: unknown; output?: unknown; error?: string };

/**
 * Collects what external calls did. It is flushed in its own transaction after the checkpoint
 * commits, so a failed audit write can never roll back a paid result.
 */
class Recorder {
  entries: Recorded[] = [];
  searches = 0;
  matches = 0;
  matchCredits = 0;
  ai: { model: ModelId; usage: AiUsage }[] = [];

  log(step: LogStepName, input: unknown, output?: unknown, error?: string) {
    this.entries.push({ step, input, output, error });
  }

  async flush(tx: Tx, ctx: Context, candidateId: string) {
    const base = { agencyId: ctx.run.agencyId, runId: ctx.run.id, mpcId: ctx.mpc.id, candidateId };
    for (const e of this.entries) await logStep(tx, { ...base, ...e });
    const usage = (operation: "search" | "match", credits: number) => ({
      agencyId: ctx.run.agencyId,
      userId: ctx.runMpc.ownerUserId,
      runId: ctx.run.id,
      provider: APOLLO_PROVIDER,
      operation,
      credits,
    });
    const rows = [
      ...Array.from({ length: this.searches }, () => usage("search", 0)),
      ...Array.from({ length: this.matches }, (_, i) => usage("match", i === 0 ? this.matchCredits : 0)),
    ];
    if (rows.length > 0) await tx.insert(providerUsage).values(rows);
    for (const a of this.ai) {
      await recordSystemAiUsage(tx, { agencyId: ctx.run.agencyId, userId: ctx.runMpc.ownerUserId, purpose: "research_contact", model: a.model, usage: a.usage });
    }
    this.entries = [];
    this.searches = 0;
    this.matches = 0;
    this.matchCredits = 0;
    this.ai = [];
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : "Unknown error");

function recordingApollo(apollo: ApolloApi, rec: Recorder): ApolloApi {
  return {
    authHealth: (key) => apollo.authHealth(key),
    async searchPeople(key, q) {
      try {
        const people = await apollo.searchPeople(key, q);
        rec.log("apollo_search", q, { people });
        return people;
      } catch (e) {
        rec.log("apollo_search", q, undefined, message(e));
        throw e;
      }
    },
    async matchPerson(key, by) {
      rec.matches++;
      try {
        const match = await apollo.matchPerson(key, by);
        // The raw email_status is kept so the catch-all call can be checked against real responses.
        rec.log("apollo_match", by, { match });
        return match;
      } catch (e) {
        rec.log("apollo_match", by, undefined, message(e));
        throw e;
      }
    },
  };
}

function recordingGenerate(generate: GenerateFn, rec: Recorder): GenerateFn {
  return (async (args: Parameters<GenerateFn>[0]) => {
    const model = args.model ?? MODELS.extract;
    const step: LogStepName = args.tools ? "web_contact" : "ai_pick";
    let usage: AiUsage = NO_USAGE;
    const input = { model, prompt: args.prompt };
    try {
      const out = await generate({
        ...args,
        onUsage: (u) => {
          usage = u;
          args.onUsage?.(u);
        },
      });
      rec.log(step, input, out);
      return out;
    } catch (e) {
      rec.log(step, input, undefined, message(e));
      throw e;
    } finally {
      rec.ai.push({ model, usage });
    }
  }) as GenerateFn;
}

/** True when a restriction or list entry names this company, by normalized name or by domain. */
function matchesCompany(value: string, names: string[], domain: string): boolean {
  const v = value.trim();
  if (!v) return false;
  const asName = normalizeCompanyName(v);
  if (asName && names.some((n) => normalizeCompanyName(n) === asName)) return true;
  const asDomain = v.includes(".") && !/\s/.test(v) ? normalizeDomain(v) : null;
  return asDomain !== null && domainMatches(domain, asDomain);
}

const uniq = <T>(xs: T[]) => [...new Set(xs)];

async function loadContext(tx: Tx, candidateId: string) {
  const [candidate] = await tx.select().from(researchCandidates).where(eq(researchCandidates.id, candidateId));
  if (!candidate) return null;
  const [run] = await tx.select().from(researchRuns).where(eq(researchRuns.id, candidate.runId));
  const [runMpc] = await tx.select().from(researchRunMpcs).where(eq(researchRunMpcs.id, candidate.runMpcId));
  const [mpc] = await tx.select().from(mpcs).where(eq(mpcs.id, candidate.mpcId));
  if (!run || !runMpc || !mpc) return null;
  const restrictions = await tx
    .select({ kind: mpcRestrictions.kind, value: mpcRestrictions.value })
    .from(mpcRestrictions)
    .where(eq(mpcRestrictions.mpcId, mpc.id));
  const [consents] = await tx.select({ n: count() }).from(mpcConsents).where(eq(mpcConsents.mpcId, mpc.id));
  let apollo: { key: string; status: "ok" | "failing" } | null = null;
  try {
    apollo = await loadApolloKey(tx);
  } catch {
    // A key that cannot be decrypted is treated like a failing one.
    apollo = null;
  }
  return { candidate, run, runMpc, mpc, restrictions, consentCount: consents?.n ?? 0, apollo };
}

/**
 * Runs one discovered company through the research steps in their fixed order: company checks,
 * hard filters, posting, target, decision maker (free), email (paid), contact checks, result.
 * Each step reads its checkpoint from research_candidates.state and skips work already saved, so a
 * retried candidate never pays for the same lookup twice. Apollo rate limits and server errors are
 * rethrown for the tick to retry; a rejected key marks the connection failing and finishes the
 * candidate as Needs research.
 */
export async function processCandidate(agencyId: string, candidateId: string, deps: PipelineDeps): Promise<"done" | "parked"> {
  const now = deps.now();
  const settings = await getSettings(agencyId);
  const loaded = await withAgency(agencyId, (tx) => loadContext(tx, candidateId));
  if (!loaded) throw new Error("Research candidate not found");
  const ctx: Context = loaded;
  if (ctx.candidate.status === "parked") return "parked";
  if (ctx.candidate.status !== "queued") return "done";

  const d = ctx.candidate.discovered as DiscoveredCompany;
  const domain = normalizeDomain(ctx.candidate.domain) ?? ctx.candidate.domain.trim().toLowerCase();
  const st: State = { ...((ctx.candidate.state as State | null) ?? {}) };
  const mpc = ctx.mpc;
  // research_runs.paid_lookups is the one source of truth: false (previews) means no paid email
  // lookup and no capacity limit.
  const preview = !ctx.run.paidLookups;
  const segments = segmentsFor({ specialtyTags: mpc.specialtyTags, location: mpc.location ?? "", targetCities: mpc.targetCities });
  const base = { agencyId, runId: ctx.run.id, mpcId: mpc.id, candidateId };
  const log = (tx: Tx, step: LogStepName, input: unknown, output?: unknown) => logStep(tx, { ...base, step, input, output });
  const save = async (tx: Tx, patch: Partial<State>) => {
    Object.assign(st, patch);
    await tx
      .update(researchCandidates)
      .set({ state: st, updatedAt: new Date() })
      .where(eq(researchCandidates.id, candidateId));
  };
  const finish = (o: Outcome, contactStep?: (tx: Tx) => Promise<{ contactId: string | null; tier: EmailTier; outcome: Outcome }>) =>
    finishCandidate({ ctx, d, st, settings, segments, domain, now, candidateId, log }, o, contactStep);

  // Every prospect needs a candidate-based reason. Discovery cleaning guarantees one; a row without it is a bug.
  if (!d.whyCompany?.trim()) {
    const error = "The discovered company has no whyCompany reason";
    await withAgency(agencyId, async (tx) => {
      await tx
        .update(researchCandidates)
        .set({ status: "failed", outcome: "failed", lastError: error, leasedUntil: null, updatedAt: new Date() })
        .where(eq(researchCandidates.id, candidateId));
      await logStep(tx, { ...base, step: "result", input: { domain, kind: d.kind }, error });
    });
    throw new Error(error);
  }

  // Steps 1 to 3: company, company checks, hard filters. Free, and checkpointed together.
  if (!st.checks) {
    await withAgency(agencyId, async (tx) => {
      const companyId = st.companyId ?? (await ensureCompany(tx, agencyId, domain, d.name));
      await tx.update(companies).set({ profile: profileFrom(d), profiledAt: now, updatedAt: now }).where(eq(companies.id, companyId));
      await tx.update(researchCandidates).set({ companyId }).where(eq(researchCandidates.id, candidateId));
      const [company] = await tx.select({ name: companies.name, isClient: companies.isClient }).from(companies).where(eq(companies.id, companyId));
      const names = uniq([d.name, company?.name ?? d.name]);

      const drops: DropCode[] = [];
      for (const name of names) {
        if (await doNotContactMatch(tx, { domain, name })) {
          drops.push("do_not_contact");
          break;
        }
      }
      if (settings.excludeRecruitingIndustry && d.isRecruitingFirm) drops.push("recruiting_firm");
      for (const r of ctx.restrictions) {
        if (r.kind !== "excluded_company" && r.kind !== "confidential") continue;
        if (matchesCompany(r.value, names, domain)) drops.push(r.kind === "confidential" ? "confidential_employer" : "mpc_excluded_company");
      }
      if (company?.isClient) drops.push("existing_client");
      if (d.kind === "speculative" && segments.length > 0) {
        const rejected = await tx
          .select({ id: firmUniverse.id })
          .from(firmUniverse)
          .where(and(eq(firmUniverse.companyId, companyId), inArray(firmUniverse.segment, segments), eq(firmUniverse.status, "rejected")))
          .limit(1);
        if (rejected.length > 0) drops.push("rejected_before");
      }

      // Prior pitches for this MPC. Whether something new turned up is decided after the decision maker search.
      const prior = await tx
        .select({ email: ledgerEvents.email, personId: contacts.apolloPersonId })
        .from(ledgerEvents)
        .leftJoin(contacts, eq(contacts.id, ledgerEvents.contactId))
        .where(and(eq(ledgerEvents.companyId, companyId), eq(ledgerEvents.mpcId, mpc.id), eq(ledgerEvents.type, "sent")));
      const checks = {
        drops: uniq(drops),
        infos: [] as InfoCode[],
        priorPitches: prior.length,
        sentPersonIds: uniq(prior.map((p) => p.personId).filter((x): x is string => !!x)),
        sentEmails: uniq(prior.map((p) => p.email).filter((x): x is string => !!x)),
      };
      await log(tx, "company_checks", { name: d.name, domain, kind: d.kind, segments }, { drops: checks.drops, priorPitches: checks.priorPitches });

      if (checks.drops.length === 0) {
        const filterMpc: FilterMpc = {
          workMode: mpc.workMode,
          employerType: mpc.employerType,
          yearsExperience: mpc.yearsExperience,
          payFloor: mpc.payFloor,
          payFloorStrict: mpc.payFloorStrict,
          regionExclusions: ctx.restrictions.filter((r) => r.kind === "region_exclusion").map((r) => r.value),
        };
        const filterInput = { locationMatch: d.locationMatch, employerType: d.employerType, licenseRegion: d.licenseRegion, salaryMax: d.salaryMax, yearsMax: d.yearsMax };
        const r = hardFilter(filterMpc, filterInput);
        if (r.drop) checks.drops.push(r.drop);
        checks.infos.push(...r.infos);
        await log(tx, "hard_filters", { mpc: filterMpc, company: filterInput }, r);
      }
      await save(tx, { companyId, checks });
    });
  }
  const checks = st.checks!;
  if (checks.drops.length > 0) return finish({ drops: checks.drops, infos: checks.infos, scored: false });

  // Step 4: posting (advertised only). Stale or unconfirmed postings never become a hiring claim.
  if (d.kind === "advertised" && !st.posting) {
    if (!d.postingUrl) return finish({ needs: ["posting_unconfirmed"], infos: checks.infos });
    const url = d.postingUrl;
    const checked = await checkPosting({ url, title: d.postingTitle, companyDomain: domain }, { fetchImpl: deps.fetchImpl, now });
    await withAgency(agencyId, async (tx) => {
      const { postingId } = await upsertPosting(tx, agencyId, st.companyId!, checked);
      const earlier = await tx
        .select({ id: prospects.id })
        .from(prospects)
        .where(and(eq(prospects.mpcId, mpc.id), eq(prospects.postingId, postingId)))
        .limit(1);
      const confirmed = checked.confirmed && checked.live && !checked.checkFailed;
      const stale =
        confirmed &&
        isPostingStale(
          { live: checked.live, firstPublishedAt: checked.job?.firstPublishedAt ?? null, sourceUpdatedAt: checked.job?.updatedAt ?? null },
          now,
          settings.stalePostingDays,
        );
      await log(tx, "posting", { url, title: d.postingTitle }, { ...checked, stale });
      await save(tx, { posting: { postingId, confirmed, stale, newPosting: earlier.length === 0, salaryMax: checked.job?.salaryMax ?? null } });
    });
  }
  if (d.kind === "advertised") {
    if (!st.posting!.confirmed) return finish({ needs: ["posting_unconfirmed"], infos: checks.infos });
    if (st.posting!.stale) return finish({ needs: ["posting_stale"], infos: checks.infos });
  }

  // Step 5: target. A slot is reserved atomically (found + 1 while found < target) before anything paid,
  // so parallel candidates can never pay past the target. A candidate that ends without a sendable
  // prospect gives its slot back. A preview has no capacity limit.
  if (!preview && !st.reserved) {
    const parked = await withAgency(agencyId, async (tx) => {
      const got = await tx
        .update(researchRunMpcs)
        .set({ found: sql`${researchRunMpcs.found} + 1`, updatedAt: new Date() })
        .where(and(eq(researchRunMpcs.id, ctx.runMpc.id), sql`${researchRunMpcs.found} < ${researchRunMpcs.target}`))
        .returning({ found: researchRunMpcs.found, target: researchRunMpcs.target });
      if (got.length > 0) {
        await save(tx, { reserved: true });
        return false;
      }
      await tx
        .update(researchCandidates)
        .set({ status: "parked", outcome: "parked", leasedUntil: null, updatedAt: new Date() })
        .where(eq(researchCandidates.id, candidateId));
      await log(tx, "result", { runMpcId: ctx.runMpc.id }, { status: "parked", reason: "target reached" });
      return true;
    });
    if (parked) return "parked";
  }

  // A company with no established fit can only go to Needs research, so no lookup is paid for it.
  if (d.scores.specialty === 0) return finish({ needs: ["fit_unestablished"], infos: checks.infos });

  // Step 6: decision maker (Apollo search is free; the AI pick is metered).
  if (!st.dm) {
    if (!ctx.apollo || ctx.apollo.status === "failing") return finish({ needs: ["provider_failing"], infos: checks.infos });
    const spent = await withAgency(agencyId, (tx) => recruiterMonthCostUsd(tx, ctx.runMpc.ownerUserId, now, settings.timeZone));
    if (spent >= RESEARCH_COST_CEILING_USD) return finish({ needs: ["budget_reached"], infos: checks.infos });

    const rec = new Recorder();
    let dm: DecisionMakerResult;
    try {
      dm = await findDecisionMaker(
        {
          domain,
          companyName: d.name,
          titles: d.decisionMakerTitles,
          reportsTo: d.reportsTo,
          locations: uniq([mpc.location ?? "", ...mpc.targetCities].map((x) => x.trim()).filter(Boolean)),
          priority: settings.decisionMakerPriority,
          hrFallback: settings.hrFallback,
          mpcRole: mpc.headlineRole ?? "",
        },
        {
          apollo: recordingApollo(deps.apollo, rec),
          key: ctx.apollo.key,
          generate: recordingGenerate(deps.generate, rec),
          onSearch: () => void rec.searches++,
          onUsage: () => {},
        },
      );
    } catch (e) {
      return handleProviderError(e, rec, ctx, candidateId, finish, checks.infos);
    }
    await withAgency(agencyId, (tx) => save(tx, { dm }));
    await withAgency(agencyId, (tx) => rec.flush(tx, ctx, candidateId));
  }
  const dm = st.dm!;
  if (!dm.found) return finish({ needs: ["no_decision_maker"], infos: checks.infos });

  // The repeat drop is decided before anything is paid for when the person is already known to have
  // been pitched. It is decided again after the match, by email, because sends imported from Gmail
  // carry no Apollo person id.
  const newPosting = st.posting?.newPosting ?? false;
  if (checks.priorPitches >= 1 && !newPosting) {
    if (dm.source === "apollo" && checks.sentPersonIds.includes(dm.personId)) {
      return finish({ drops: ["already_pitched_for_mpc"], infos: checks.infos });
    }
    if (dm.source === "web") {
      // Without an address there is no way to tell whether this person was pitched before, so nothing is paid.
      if (!dm.email) return finish({ needs: ["no_verified_email"], infos: checks.infos });
      if (checks.sentEmails.includes(dm.email)) return finish({ drops: ["already_pitched_for_mpc"], infos: checks.infos });
    }
  }

  // Step 7: email. A preview never pays for a lookup.
  if (preview) return finish({ needs: ["preview_no_lookup"], infos: checks.infos });
  if (!st.email) {
    // A person this agency already matched keeps the work email stored for them: no paid match again.
    const personId = dm.source === "apollo" ? dm.personId : null;
    const known = personId ? await withAgency(agencyId, (tx) => storedEmailFor(tx, personId, domain)) : null;
    if (known) {
      await withAgency(agencyId, async (tx) => {
        await save(tx, { email: known.lookup });
        await log(tx, "apollo_match", { id: personId }, { reused: true, contactId: known.contactId, email: known.lookup.email, tier: known.lookup.tier, tierFrom: known.tierFrom });
      });
    }
  }
  if (!st.email) {
    if (!ctx.apollo || ctx.apollo.status === "failing") return finish({ needs: ["provider_failing"], infos: checks.infos });
    const rec = new Recorder();
    let email: EmailLookup;
    try {
      email = await lookupEmail(dm, domain, {
        apollo: recordingApollo(deps.apollo, rec),
        key: ctx.apollo.key,
        // Decided in the result transaction, so nothing can fail between the paid match and its checkpoint.
        inAgencyMail: async () => false,
        onMatch: (credits) => void (rec.matchCredits += credits),
      });
    } catch (e) {
      return handleProviderError(e, rec, ctx, candidateId, finish, checks.infos);
    }
    if (dm.source === "web" && rec.matches === 0) {
      rec.log("web_contact", { url: dm.url }, { email: email.email, tier: email.tier, publishedOnSite: true });
    }
    await withAgency(agencyId, (tx) => save(tx, { email }));
    await withAgency(agencyId, (tx) => rec.flush(tx, ctx, candidateId));
  }

  // Steps 8 and 9: contact checks and result, in one transaction.
  const lookup = st.email!;
  return finish({ infos: checks.infos }, async (tx) => {
    const drops: DropCode[] = [];
    const needs: NeedsCode[] = [];
    const flags: FlagCode[] = [];
    const infos: InfoCode[] = [];
    const email = lookup.email;
    let contactId: string | null = null;

    // T5: an unverified address on the company domain that the agency's own mail already used.
    let tier: EmailTier = email ? lookup.tier : "T6";
    if (email && tier === "T6") {
      const used = await tx
        .select({ id: ledgerEvents.id })
        .from(ledgerEvents)
        .where(and(eq(ledgerEvents.email, email), inArray(ledgerEvents.type, ["sent", "follow_up_sent"])))
        .limit(1);
      if (used.length > 0) tier = "T5";
    }

    const suppressed = email ? await suppressionFor(tx, email) : null;
    if (suppressed) drops.push("suppressed");
    if (email && !suppressed) {
      const [row] = await tx
        .insert(contacts)
        .values({ agencyId, email, companyId: st.companyId!, name: lookup.name, title: dm.title || null, apolloPersonId: lookup.apolloPersonId })
        .onConflictDoUpdate({
          target: [contacts.agencyId, contacts.email],
          set: {
            name: sql`coalesce(${contacts.name}, excluded.name)`,
            title: sql`coalesce(excluded.title, ${contacts.title})`,
            companyId: sql`coalesce(${contacts.companyId}, excluded.company_id)`,
            apolloPersonId: sql`coalesce(excluded.apollo_person_id, ${contacts.apolloPersonId})`,
            updatedAt: new Date(),
          },
        })
        .returning({ id: contacts.id });
      contactId = row!.id;
    }

    // The person is new only if neither their Apollo id nor the matched address was pitched for this MPC here.
    const knownPerson = (dm.source === "apollo" && checks.sentPersonIds.includes(dm.personId)) || (email !== null && checks.sentEmails.includes(email));
    const newDm = !knownPerson && (email !== null || dm.source === "apollo");

    const since = new Date(now.getTime() - settings.repeatWindowDays * DAY_MS);
    const last = email ? await lastContactAt(tx, email) : null;
    const activity = await companyActivity(tx, domain, since);
    const [company] = await tx.select({ name: companies.name }).from(companies).where(eq(companies.id, st.companyId!));
    const names = uniq([d.name, company?.name ?? d.name]);
    const repeatInput = {
      sameContactInWindow: last !== null && last >= since,
      otherContactsInWindow: activity.contactedEmails.filter((e) => e !== email).length,
      companyOnLargeFirmList: settings.largeFirmList.some((entry) => matchesCompany(entry, names, domain)),
      declinedEver: activity.declinedAt !== null,
      priorPitchesSameMpc: checks.priorPitches,
      newPostingOrNewDecisionMaker: newPosting || newDm,
    };
    const rep = repeatFlags(repeatInput);
    if (rep.drop) drops.push(rep.drop);
    flags.push(...rep.flags);
    infos.push(...rep.infos);
    if (ctx.consentCount === 0) flags.push("no_consent");
    if (d.noRecruiters) flags.push("no_recruiters");
    if (mpc.yearsExperience === null || mpc.payTarget === null) flags.push("mpc_open_question");
    if (tier === "T2" || tier === "T4" || tier === "T5") flags.push("weak_email_tier");
    if (tier === "T6") needs.push("no_verified_email");

    await log(
      tx,
      "contact_checks",
      { email, tier, rawStatus: lookup.rawStatus, knownPerson, repeat: repeatInput, consent: ctx.consentCount > 0 },
      { suppressed: suppressed !== null, drops, needs, flags, infos },
    );
    return { contactId, tier, outcome: { drops, needs, flags, infos } };
  });
}

/**
 * The work email this agency already stored for an Apollo person, on the company's domain, or null.
 * contacts keeps no tier, so the tier is the one the latest prospect with this contact recorded;
 * nothing stores a verification status, so with no such prospect it is T6 (unverified).
 */
async function storedEmailFor(
  tx: Tx,
  personId: string,
  domain: string,
): Promise<{ lookup: EmailLookup; contactId: string; tierFrom: "prospect" | "none" } | null> {
  const rows = await tx
    .select({ id: contacts.id, email: contacts.email, name: contacts.name })
    .from(contacts)
    .where(eq(contacts.apolloPersonId, personId))
    .orderBy(desc(contacts.updatedAt));
  const contact = rows.find((r) => {
    const d = domainOf(r.email);
    return !isFreemail(d) && domainMatches(d, domain);
  });
  if (!contact) return null;
  const [prior] = await tx
    .select({ tier: prospects.emailTier })
    .from(prospects)
    .where(and(eq(prospects.contactId, contact.id), isNotNull(prospects.emailTier)))
    .orderBy(desc(prospects.createdAt))
    .limit(1);
  const tier: EmailTier = prior?.tier ?? "T6";
  return {
    lookup: { email: contact.email, tier, name: contact.name, apolloPersonId: personId, rawStatus: null },
    contactId: contact.id,
    tierFrom: prior?.tier ? "prospect" : "none",
  };
}

/**
 * Unauthorized or out of credits: mark the key failing and finish as Needs research, with no retry.
 * The candidates after it then see a failing key and go to Needs research too. Anything else is
 * rethrown for the tick to retry.
 */
async function handleProviderError(
  e: unknown,
  rec: Recorder,
  ctx: Context,
  candidateId: string,
  finish: (o: Outcome) => Promise<"done" | "parked">,
  infos: InfoCode[],
): Promise<"done" | "parked"> {
  const credits = e instanceof ApolloError && e.kind === "credits_exhausted";
  const unauthorized = credits || (e instanceof ApolloError && e.kind === "unauthorized");
  // Marking the key failing commits on its own, so a failed audit write cannot undo it.
  if (unauthorized) await withAgency(ctx.run.agencyId, (tx) => markApolloFailing(tx, credits ? CREDITS_REASON : FAILING_REASON));
  await withAgency(ctx.run.agencyId, (tx) => rec.flush(tx, ctx, candidateId));
  if (!unauthorized) throw e;
  return finish({ needs: ["provider_failing"], infos });
}

type FinishEnv = {
  ctx: Context;
  d: DiscoveredCompany;
  st: State;
  settings: Settings;
  segments: string[];
  domain: string;
  now: Date;
  candidateId: string;
  log: (tx: Tx, step: LogStepName, input: unknown, output?: unknown) => Promise<void>;
};

/** Step 9: score, classify, insert the prospect, count it, update the universe and record a proposed event. */
async function finishCandidate(
  env: FinishEnv,
  early: Outcome,
  contactStep?: (tx: Tx) => Promise<{ contactId: string | null; tier: EmailTier; outcome: Outcome }>,
): Promise<"done"> {
  const { ctx, d, st, segments, domain, now, candidateId, log } = env;
  const agencyId = ctx.run.agencyId;
  await withAgency(agencyId, async (tx) => {
    let contactId: string | null = null;
    let finalTier: EmailTier | null = null;
    let o: Outcome = early;
    if (contactStep) {
      const r = await contactStep(tx);
      contactId = r.contactId;
      finalTier = r.tier;
      o = {
        ...early,
        drops: [...(early.drops ?? []), ...(r.outcome.drops ?? [])],
        needs: [...(early.needs ?? []), ...(r.outcome.needs ?? [])],
        flags: [...(early.flags ?? []), ...(r.outcome.flags ?? [])],
        infos: [...(early.infos ?? []), ...(r.outcome.infos ?? [])],
      };
    }
    const drops = uniq(o.drops ?? []);
    const needs = uniq(o.needs ?? []);
    const flags = uniq(o.flags ?? []);
    const infos = uniq(o.infos ?? []);
    const bucket: Bucket = classify({ drops, needs, flags });

    const dm = st.dm?.found ? st.dm : null;
    const tier: EmailTier | null = finalTier ?? (st.email ? (st.email.email ? st.email.tier : "T6") : null);
    let score: Score | null = null;
    if (o.scored !== false) {
      const parts = {
        specialty: d.scores.specialty,
        seniority: d.scores.seniority,
        location: d.scores.location,
        pay: payScore({ payFloor: ctx.mpc.payFloor, payTarget: ctx.mpc.payTarget }, st.posting?.salaryMax ?? d.salaryMax),
        // A speculative company never carries a hiring signal.
        hiringSignal: d.kind === "advertised" ? d.scores.hiringSignal : 0,
        decisionMaker: dm ? decisionMakerScore(dm.rule) : 0,
        emailTier: tier ? tierScore(tier) : 0,
      };
      score = { ...parts, total: Object.values(parts).reduce((a, b) => a + b, 0) };
    }

    const companyId = st.companyId!;
    const values = {
      agencyId,
      runId: ctx.run.id,
      mpcId: ctx.mpc.id,
      companyId,
      contactId,
      postingId: d.kind === "advertised" ? (st.posting?.postingId ?? null) : null,
      kind: d.kind,
      bucket,
      score,
      scoreTotal: score?.total ?? null,
      emailTier: tier,
      codes: [...drops, ...needs, ...flags],
      infos,
      whyCompany: d.whyCompany.trim() || ctx.candidate.companyName,
      whyPerson: dm?.whyPerson || null,
    };
    const inserted = await tx.insert(prospects).values(values).onConflictDoNothing().returning({ id: prospects.id });
    const prospectId =
      inserted[0]?.id ??
      (
        await tx
          .select({ id: prospects.id })
          .from(prospects)
          .where(and(eq(prospects.runId, ctx.run.id), eq(prospects.mpcId, ctx.mpc.id), eq(prospects.companyId, companyId)))
      )[0]!.id;
    const sendable = bucket === "clean" || bucket === "flagged";

    // A newly inserted sendable prospect keeps its reserved slot (or takes one if it had none, such as
    // a preview). Any other outcome gives a reserved slot back, which requeues the candidates parked on it.
    const keep = sendable && inserted.length > 0;
    if (keep && !st.reserved) {
      await tx
        .update(researchRunMpcs)
        .set({ found: sql`${researchRunMpcs.found} + 1`, updatedAt: new Date() })
        .where(eq(researchRunMpcs.id, ctx.runMpc.id));
    } else if (!keep && st.reserved) {
      await giveSlotBack(tx, ctx.runMpc.id);
    }
    const finalState: State = { ...st, reserved: keep };

    const reject = drops.find((c) => UNIVERSE_REJECT_CODES.includes(c));
    for (const segment of segments) {
      await tx
        .insert(firmUniverse)
        .values({ agencyId, segment, companyId, status: reject ? "rejected" : "considered", reason: reject ?? null, lastMpcId: ctx.mpc.id })
        .onConflictDoUpdate({
          target: [firmUniverse.agencyId, firmUniverse.segment, firmUniverse.companyId],
          // A company-level rejection always sticks; anything else never downgrades a rejected or pitched row.
          set: reject
            ? { status: "rejected", reason: reject, lastMpcId: ctx.mpc.id, updatedAt: new Date() }
            : { lastMpcId: ctx.mpc.id, updatedAt: new Date() },
        });
    }

    const email = st.email?.email ?? null;
    if (sendable && email && contactId) {
      await recordEvents(
        tx,
        agencyId,
        [
          {
            type: "proposed",
            email,
            name: st.email?.name ?? null,
            companyName: d.name,
            occurredAt: now,
            source: "rge",
            dedupeKey: `proposed:${prospectId}`,
            mpcId: ctx.mpc.id,
            userId: ctx.runMpc.ownerUserId,
          },
        ],
        { ownDomains: await ownDomains(tx) },
      );
    }

    await tx
      .update(researchCandidates)
      .set({ status: "done", outcome: bucket, companyId, state: finalState, leasedUntil: null, updatedAt: new Date() })
      .where(eq(researchCandidates.id, candidateId));
    await log(tx, "result", { domain, kind: d.kind }, { prospectId, bucket, codes: values.codes, infos, score, emailTier: tier });
  });
  return "done";
}

/**
 * Frees one target slot of a run MPC and returns its parked candidates to the queue. The reservation
 * gate at step 5 keeps them from overshooting the target when they run again.
 */
async function giveSlotBack(tx: Tx, runMpcId: string): Promise<void> {
  await tx
    .update(researchRunMpcs)
    .set({ found: sql`greatest(${researchRunMpcs.found} - 1, 0)`, updatedAt: new Date() })
    .where(eq(researchRunMpcs.id, runMpcId));
  await tx
    .update(researchCandidates)
    .set({ status: "queued", outcome: null, updatedAt: new Date() })
    .where(and(eq(researchCandidates.runMpcId, runMpcId), eq(researchCandidates.status, "parked")));
}

/**
 * Gives back the target slot a candidate reserved. The tick calls this when it gives up on a
 * candidate (for example after its last failed attempt), so a dead candidate never holds a slot.
 */
export async function releaseReservation(agencyId: string, candidateId: string): Promise<void> {
  await withAgency(agencyId, async (tx) => {
    const [c] = await tx
      .select({ state: researchCandidates.state, runMpcId: researchCandidates.runMpcId, status: researchCandidates.status })
      .from(researchCandidates)
      .where(eq(researchCandidates.id, candidateId))
      .for("update");
    const state = (c?.state as State | null) ?? {};
    if (!c || !state.reserved || c.status === "done") return;
    await giveSlotBack(tx, c.runMpcId);
    await tx
      .update(researchCandidates)
      .set({ state: { ...state, reserved: false }, updatedAt: new Date() })
      .where(eq(researchCandidates.id, candidateId));
  });
}
