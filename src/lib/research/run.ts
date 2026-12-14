// Daily research runs: planning at 05:00 agency time, discovery per MPC, and finishing a run.
// The cron tick (tick.ts) drives these; every database step runs inside withAgency.

import { and, asc, count, desc, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { Tx } from "@/db/client";
import {
  aiUsage,
  companyDomains,
  memberships,
  mpcCredentials,
  mpcFacts,
  mpcRestrictions,
  mpcs,
  postings,
  prospects,
  providerUsage,
  researchCandidates,
  researchRunMpcs,
  researchRuns,
} from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { costUsd, MODELS, NO_USAGE, PRICES, type AiUsage, type GenerateFn, type ModelId } from "@/lib/ai/models";
import { recordSystemAiUsage, recruiterMonthCostUsd, RESEARCH_COST_CEILING_USD } from "@/lib/ai/usage";
import { loadApolloKey } from "@/lib/apollo/connection";
import { getSettings } from "@/lib/settings/get";
import type { Settings, Weekday } from "@/lib/settings-defaults";
import { allocate, assignOverlaps, capacityByOwner, type AllocMpc } from "./allocate";
import { discoverCompanies, MAX_DISCOVERY_LIMIT, type DiscoveredCompany, type DiscoveryMpc } from "./discover";
import { logStep } from "./log";
import { checkPosting, upsertPosting } from "./postings";
import { loadKnownFirms, segmentsFor } from "./segments";
import { CODE_TEXT, type DropCode, type NeedsCode } from "./types";

/** Research starts at 05:00 agency time ("default 5:00 AM"). A constant for now; the setting can be exposed later. */
export const RESEARCH_START = "05:00";
export const LEASE_MS = 300_000;
export const MAX_ATTEMPTS = 3;
export const EXHAUSTED_AFTER = 3;
export const PREVIEW_LIMITS = { perMpcPerDay: 1, perAgencyPerDay: 10 } as const;

/** Postings re-checked per call, most recently used first. The rest wait for the next tick. */
const RECHECK_LIMIT = 50;
/** One posting check can take up to the ATS timeout (15 s); none starts with less time than this left. */
export const RECHECK_MIN_MS = 20_000;

export const STOP_NO_CAPACITY = "No connected inbox, nothing researched";
export const STOP_NO_KEY = "No data provider key connected, nothing researched";
export const STOP_KEY_FAILING = "The data provider key is failing, nothing researched";
export const STOP_NO_MPCS = "No active MPC to research";
export const STOP_OUT_OF_TIME = "Ran out of time before the send window closed";
export const STOP_PREVIEW_EXPIRED = "The preview did not finish on the day it started";
/** The candidate outcome for a company another run MPC took (Call 4). */
export const TAKEN_OUTCOME = "taken_by_higher_priority";
/**
 * The candidate outcome for a company that already has an open Clean or Flagged prospect for this
 * MPC from an earlier daily run. It is not researched again, so no paid lookup is repeated for it.
 */
export const PROSPECTED_OUTCOME = "already_prospected";
/** Candidate outcomes that count as dropped before research. */
export const PRE_RESEARCH_DROPS = [TAKEN_OUTCOME, PROSPECTED_OUTCOME];

function localParts(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
  }).formatToParts(now);
  const v = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "";
  return {
    date: `${v("year")}-${v("month")}-${v("day")}`,
    time: `${v("hour")}:${v("minute")}`,
    weekday: v("weekday").toLowerCase().slice(0, 3) as Weekday,
  };
}

/** The agency's local calendar date, YYYY-MM-DD. */
export function localDate(now: Date, timeZone: string): string {
  return localParts(now, timeZone).date;
}

/** The agency's local wall-clock time, HH:MM (24 hour). */
export function localTime(now: Date, timeZone: string): string {
  return localParts(now, timeZone).time;
}

/**
 * Which runs may start new work now: previews always, today's daily run only until the send
 * window closes. Used by the tick's claims and its settle step.
 */
export function dailyWindow(now: Date, settings: Settings): { today: string; open: boolean } {
  const local = localParts(now, settings.timeZone);
  return { today: local.date, open: local.time < settings.sendWindow.end };
}

const message = (e: unknown) => (e instanceof Error ? e.message : "Unknown error");

/**
 * Creates and plans today's daily run when it is due: a send day, at or after 05:00 local and before
 * the send window closes, with no daily run yet for the local date. Returns the run id or null.
 * Zero capacity, or no usable data provider key, creates a run that is already done and nothing else runs.
 */
export async function ensureDailyRun(
  agencyId: string,
  now: Date,
  deps: { fetchImpl?: typeof fetch; deadline?: number } = {},
): Promise<string | null> {
  const settings = await getSettings(agencyId);
  const local = localParts(now, settings.timeZone);
  if (!settings.sendDays.includes(local.weekday)) return null;
  if (local.time < RESEARCH_START || local.time >= settings.sendWindow.end) return null;

  const planned = await withAgency(agencyId, async (tx) => {
    const existing = await tx
      .select({ id: researchRuns.id })
      .from(researchRuns)
      .where(and(eq(researchRuns.kind, "daily"), eq(researchRuns.runDate, local.date)))
      .limit(1);
    if (existing.length > 0) return null;

    const capacity = await capacityByOwner(tx, settings);
    const capacityTotal = [...capacity.values()].reduce((s, n) => s + n, 0);
    // The partial unique index (one daily run per local date) settles a race between two ticks.
    const [run] = await tx
      .insert(researchRuns)
      .values({ agencyId, kind: "daily", runDate: local.date, capacityTotal })
      .onConflictDoNothing()
      .returning({ id: researchRuns.id });
    if (!run) return null;
    const stop = async (reason: string) => {
      await tx.update(researchRuns).set({ status: "done", stopReason: reason, updatedAt: new Date() }).where(eq(researchRuns.id, run.id));
      return { runId: run.id, planned: false };
    };

    // Research only fills capacity: with no inbox nothing can be sent, so nothing is researched.
    if (capacityTotal <= 0) return stop(STOP_NO_CAPACITY);
    let key: Awaited<ReturnType<typeof loadApolloKey>> = null;
    try {
      key = await loadApolloKey(tx);
    } catch {
      key = null;
    }
    // Without a usable key no prospect can get a verified email, so no paid AI discovery runs either.
    if (!key) return stop(STOP_NO_KEY);
    if (key.status === "failing") return stop(STOP_KEY_FAILING);

    const eligible = await tx
      .select({ mpcId: mpcs.id, ownerUserId: mpcs.ownerUserId, overlapPriority: mpcs.overlapPriority, createdAt: mpcs.createdAt })
      .from(mpcs)
      .innerJoin(memberships, and(eq(memberships.agencyId, mpcs.agencyId), eq(memberships.userId, mpcs.ownerUserId)))
      .where(and(eq(mpcs.status, "active"), eq(memberships.status, "active"), isNull(mpcs.exhaustedAt)));
    const targets = allocate(eligible, capacity);
    const rows = eligible
      .filter((m) => (targets.get(m.mpcId) ?? 0) > 0)
      .map((m) => ({ agencyId, runId: run.id, mpcId: m.mpcId, ownerUserId: m.ownerUserId, target: targets.get(m.mpcId)! }));
    if (rows.length === 0) return stop(STOP_NO_MPCS);
    await tx.insert(researchRunMpcs).values(rows);
    return { runId: run.id, planned: true };
  });
  if (!planned) return null;
  if (planned.planned) {
    await recheckPostings(agencyId, planned.runId, now, { fetchImpl: deps.fetchImpl, deadline: deps.deadline });
  } else {
    await finishRun(agencyId, planned.runId);
  }
  return planned.runId;
}

/**
 * Re-checks the postings behind open advertised prospects from earlier daily runs. A posting that is
 * no longer live moves its prospects to Needs research with posting_gone, so no draft ever tells a
 * firm it is hiring when it is not. A failed check changes nothing.
 *
 * Bounded by the deadline: no check starts with less than RECHECK_MIN_MS left. A posting counts as
 * re-checked for this run once its row was updated after the run started (upsertPosting always
 * touches updated_at), so the tick calls this again and it carries on where it stopped.
 */
export async function recheckPostings(
  agencyId: string,
  runId: string,
  now: Date,
  opts: { fetchImpl?: typeof fetch; deadline?: number } = {},
): Promise<number> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
  if (Date.now() + RECHECK_MIN_MS > deadline) return 0;
  const [run] = await withAgency(agencyId, (tx) =>
    tx.select({ startedAt: researchRuns.startedAt, kind: researchRuns.kind, status: researchRuns.status }).from(researchRuns).where(eq(researchRuns.id, runId)),
  );
  if (!run || run.kind !== "daily" || run.status !== "running") return 0;
  const domainOf = sql<string | null>`(select min(${companyDomains.domain}) from ${companyDomains} where ${companyDomains.companyId} = ${postings.companyId})`;
  const rows = await withAgency(agencyId, (tx) =>
    tx
      .select({ postingId: postings.id, url: postings.url, title: postings.title, companyId: postings.companyId, domain: domainOf })
      .from(prospects)
      .innerJoin(researchRuns, eq(researchRuns.id, prospects.runId))
      .innerJoin(postings, eq(postings.id, prospects.postingId))
      .where(
        and(
          eq(prospects.kind, "advertised"),
          eq(prospects.status, "open"),
          inArray(prospects.bucket, ["clean", "flagged"]),
          eq(researchRuns.kind, "daily"),
          ne(prospects.runId, runId),
          lt(postings.updatedAt, run.startedAt),
        ),
      )
      .groupBy(postings.id)
      // Most recently used postings first: their prospects are the likeliest to be drafted next.
      .orderBy(desc(sql`max(${prospects.createdAt})`), asc(postings.id))
      .limit(RECHECK_LIMIT),
  );
  let checkedCount = 0;
  for (const row of rows) {
    if (Date.now() + RECHECK_MIN_MS > deadline) break;
    checkedCount++;
    const checked = await checkPosting({ url: row.url, title: row.title, companyDomain: row.domain ?? "" }, { fetchImpl, now });
    // An aggregator posting can never be checked, so it is never called gone here.
    const gone = !checked.checkFailed && !checked.live && checked.source !== "aggregator";
    await withAgency(agencyId, async (tx) => {
      await upsertPosting(tx, agencyId, row.companyId, checked);
      let moved = 0;
      if (gone) {
        const updated = await tx
          .update(prospects)
          .set({ bucket: "needs_research", codes: sql`array_append(${prospects.codes}, 'posting_gone')`, updatedAt: new Date() })
          .where(
            and(
              eq(prospects.postingId, row.postingId),
              eq(prospects.status, "open"),
              eq(prospects.kind, "advertised"),
              inArray(prospects.bucket, ["clean", "flagged"]),
              ne(prospects.runId, runId),
            ),
          )
          .returning({ id: prospects.id });
        moved = updated.length;
      }
      await logStep(tx, {
        agencyId,
        runId,
        step: "posting",
        input: { url: row.url, recheck: true },
        output: { live: checked.live, confirmed: checked.confirmed, checkFailed: checked.checkFailed ?? false, gone, moved },
      });
    });
  }
  return checkedCount;
}

/** Companies asked of discovery for a run MPC: twice its target, at least 1, at most MAX_DISCOVERY_LIMIT. */
export function discoveryLimit(target: number): number {
  return Math.max(1, Math.min(MAX_DISCOVERY_LIMIT, target * 2));
}

export type DiscoveryDeps = { generate: GenerateFn; now: () => Date };

/**
 * Discovery for one run MPC: load the MPC and what the agency already knows, ask the model for
 * companies, settle overlaps with the run's other MPCs, and queue the rest as candidates. The model
 * call is always metered, even when it fails. A failure is rethrown for the tick to retry.
 */
export async function runDiscovery(agencyId: string, runMpcId: string, deps: DiscoveryDeps): Promise<void> {
  const now = deps.now();
  const settings = await getSettings(agencyId);
  const loaded = await withAgency(agencyId, async (tx) => {
    const [runMpc] = await tx.select().from(researchRunMpcs).where(eq(researchRunMpcs.id, runMpcId));
    if (!runMpc) return null;
    const [run] = await tx.select().from(researchRuns).where(eq(researchRuns.id, runMpc.runId));
    const [mpc] = await tx.select().from(mpcs).where(eq(mpcs.id, runMpc.mpcId));
    if (!run || !mpc) return null;
    const credentials = await tx.select({ kind: mpcCredentials.kind, region: mpcCredentials.region }).from(mpcCredentials).where(eq(mpcCredentials.mpcId, mpc.id));
    const facts = await tx
      .select({ text: mpcFacts.text })
      .from(mpcFacts)
      .where(and(eq(mpcFacts.mpcId, mpc.id), inArray(mpcFacts.status, ["usable", "confirmed"])))
      .orderBy(asc(mpcFacts.createdAt));
    const restrictions = await tx
      .select({ value: mpcRestrictions.value })
      .from(mpcRestrictions)
      .where(and(eq(mpcRestrictions.mpcId, mpc.id), inArray(mpcRestrictions.kind, ["excluded_company", "confidential"])));
    const segments = segmentsFor({ specialtyTags: mpc.specialtyTags, location: mpc.location ?? "", targetCities: mpc.targetCities });
    const known = await loadKnownFirms(tx, mpc.id, segments);
    const spent = await recruiterMonthCostUsd(tx, runMpc.ownerUserId, now, settings.timeZone);
    return { runMpc, run, mpc, credentials, facts, restrictions, segments, known, spent };
  });
  if (!loaded) throw new Error("Research run MPC not found");
  const { runMpc, run, mpc, known, segments } = loaded;
  if (run.status !== "running" || runMpc.status === "done" || runMpc.status === "qualifying") return;

  // The owner's month-to-date AI cost is at the ceiling: no paid AI step runs for their MPCs.
  if (loaded.spent >= RESEARCH_COST_CEILING_USD) {
    await withAgency(agencyId, async (tx) => {
      await closeRunMpc(tx, runMpcId, CODE_TEXT.budget_reached);
      await logStep(tx, { agencyId, runId: run.id, mpcId: mpc.id, step: "discovery", input: { segments }, output: { skipped: "budget_reached" } });
    });
    return;
  }

  const input: DiscoveryMpc = {
    headlineRole: mpc.headlineRole ?? "",
    location: mpc.location ?? "",
    targetCities: mpc.targetCities,
    yearsExperience: mpc.yearsExperience,
    seniority: mpc.seniority,
    specialtyTags: mpc.specialtyTags,
    credentials: loaded.credentials,
    workMode: mpc.workMode,
    employerType: mpc.employerType,
    payTarget: mpc.payTarget,
    facts: loaded.facts.map((f) => f.text),
    avoidCompanies: loaded.restrictions.map((r) => r.value),
  };
  // Twice the target leaves room for companies the filters drop, up to the discovery maximum.
  const limit = discoveryLimit(runMpc.target);
  let usage: AiUsage = NO_USAGE;
  let result: Awaited<ReturnType<typeof discoverCompanies>> | null = null;
  let failure: unknown = null;
  try {
    result = await discoverCompanies(input, known, limit, { generate: deps.generate, onUsage: (u) => (usage = u) });
  } catch (e) {
    failure = e;
  }
  await withAgency(agencyId, async (tx) => {
    await recordSystemAiUsage(tx, { agencyId, userId: runMpc.ownerUserId, purpose: "research_discovery", model: MODELS.discovery, usage });
    await logStep(tx, {
      agencyId,
      runId: run.id,
      mpcId: mpc.id,
      step: "discovery",
      input: { model: MODELS.discovery, segments, limit, avoid: known.avoid.length, revisit: known.revisit.length, facts: input.facts.length },
      output: result ? { companies: result.companies, shortfallNote: result.shortfallNote } : undefined,
      error: failure ? message(failure) : undefined,
    });
  });
  if (failure) throw failure;
  await queueCandidates(agencyId, run.id, runMpc, result!.companies, result!.shortfallNote);
}

/**
 * Inserts the discovered companies as candidates. When another MPC of the run already lists a
 * domain, assignOverlaps decides (Call 4). A winner takes the company over only while the other
 * MPC's candidate has not started; once it has, the company stays with it and the newcomer drops it,
 * so one company is never researched twice in a run.
 */
async function queueCandidates(
  agencyId: string,
  runId: string,
  runMpc: typeof researchRunMpcs.$inferSelect,
  companies: DiscoveredCompany[],
  shortfallNote: string | null,
): Promise<void> {
  await withAgency(agencyId, async (tx) => {
    // One discovery at a time settles overlaps for a run.
    const [run] = await tx.select({ status: researchRuns.status }).from(researchRuns).where(eq(researchRuns.id, runId)).for("update");
    const running = run?.status === "running";
    // A run MPC closed meanwhile (run stopped or finished, discovery given up) takes no candidates.
    const [current] = await tx.select({ status: researchRunMpcs.status }).from(researchRunMpcs).where(eq(researchRunMpcs.id, runMpc.id));
    if (!current || current.status === "done") return;
    const alloc: AllocMpc[] = await tx
      .select({ mpcId: researchRunMpcs.mpcId, ownerUserId: researchRunMpcs.ownerUserId, overlapPriority: mpcs.overlapPriority, createdAt: mpcs.createdAt })
      .from(researchRunMpcs)
      .innerJoin(mpcs, eq(mpcs.id, researchRunMpcs.mpcId))
      .where(eq(researchRunMpcs.runId, runId));
    const others = await tx
      .select({
        id: researchCandidates.id,
        mpcId: researchCandidates.mpcId,
        domain: researchCandidates.domain,
        status: researchCandidates.status,
        attempts: researchCandidates.attempts,
        leasedUntil: researchCandidates.leasedUntil,
        outcome: researchCandidates.outcome,
      })
      .from(researchCandidates)
      .where(and(eq(researchCandidates.runId, runId), ne(researchCandidates.mpcId, runMpc.mpcId)));
    // Domains with an open Clean or Flagged prospect for this MPC from an earlier daily run. Previews
    // and Needs research rows do not count: those companies may be researched again.
    const openDomains = await tx
      .select({ domain: companyDomains.domain })
      .from(prospects)
      .innerJoin(researchRuns, eq(researchRuns.id, prospects.runId))
      .innerJoin(companyDomains, eq(companyDomains.companyId, prospects.companyId))
      .where(
        and(
          eq(prospects.mpcId, runMpc.mpcId),
          eq(prospects.status, "open"),
          inArray(prospects.bucket, ["clean", "flagged"]),
          ne(researchRuns.kind, "preview"),
          ne(prospects.runId, runId),
        ),
      );
    const prospected = new Set(openDomains.map((r) => r.domain.trim().toLowerCase()));

    for (const c of companies) {
      const domain = c.domain.trim().toLowerCase();
      if (prospected.has(domain)) {
        const [row] = await tx
          .insert(researchCandidates)
          .values({
            agencyId,
            runId,
            runMpcId: runMpc.id,
            mpcId: runMpc.mpcId,
            companyName: c.name,
            domain,
            kind: c.kind,
            discovered: c,
            status: "done",
            outcome: PROSPECTED_OUTCOME,
          })
          .onConflictDoNothing()
          .returning({ id: researchCandidates.id });
        if (row) {
          await logStep(tx, { agencyId, runId, mpcId: runMpc.mpcId, candidateId: row.id, step: "result", input: { domain }, output: { status: "done", drop: PROSPECTED_OUTCOME } });
        }
        continue;
      }
      // A row dropped before research (taken, or already prospected for its own MPC) holds nothing.
      const holders = others.filter((o) => o.domain === domain && !PRE_RESEARCH_DROPS.includes(o.outcome ?? ""));
      let taken = false;
      if (holders.length > 0) {
        const winners = assignOverlaps([...holders.map((h) => ({ mpcId: h.mpcId, domain })), { mpcId: runMpc.mpcId, domain }], alloc);
        if (winners.get(domain) !== runMpc.mpcId) {
          taken = true;
        } else {
          for (const h of holders) {
            const released = await tx
              .update(researchCandidates)
              .set({ status: "done", outcome: TAKEN_OUTCOME, leasedUntil: null, updatedAt: new Date() })
              .where(
                and(
                  eq(researchCandidates.id, h.id),
                  eq(researchCandidates.status, "queued"),
                  eq(researchCandidates.attempts, 0),
                  isNull(researchCandidates.leasedUntil),
                ),
              )
              .returning({ id: researchCandidates.id });
            if (released.length === 0) {
              taken = true;
              continue;
            }
            h.outcome = TAKEN_OUTCOME;
            await logStep(tx, { agencyId, runId, mpcId: h.mpcId, candidateId: h.id, step: "result", input: { domain }, output: { status: "done", drop: TAKEN_OUTCOME } });
          }
        }
      }
      const [row] = await tx
        .insert(researchCandidates)
        .values({
          agencyId,
          runId,
          runMpcId: runMpc.id,
          mpcId: runMpc.mpcId,
          companyName: c.name,
          domain,
          kind: c.kind,
          discovered: c,
          status: taken ? "done" : running ? "queued" : "parked",
          outcome: taken ? TAKEN_OUTCOME : running ? null : "parked",
        })
        .onConflictDoNothing()
        .returning({ id: researchCandidates.id });
      if (row && taken) {
        await logStep(tx, { agencyId, runId, mpcId: runMpc.mpcId, candidateId: row.id, step: "result", input: { domain }, output: { status: "done", drop: TAKEN_OUTCOME } });
      }
      if (row && !taken) others.push({ id: row.id, mpcId: runMpc.mpcId, domain, status: "queued", attempts: 0, leasedUntil: null, outcome: null });
    }
    await tx
      .update(researchRunMpcs)
      .set({ status: "qualifying", discoveryNote: shortfallNote, leasedUntil: null, updatedAt: new Date() })
      // A run MPC already closed (done, e.g. the run was stopped meanwhile) stays closed.
      .where(and(eq(researchRunMpcs.id, runMpc.id), ne(researchRunMpcs.status, "done")));
  });
}

/** Ends a run MPC early with a reason (budget reached, discovery failed). finishRun keeps that reason. */
export async function closeRunMpc(tx: Tx, runMpcId: string, reason: string): Promise<void> {
  await tx
    .update(researchRunMpcs)
    .set({ status: "done", shortfallReason: reason, leasedUntil: null, updatedAt: new Date() })
    .where(eq(researchRunMpcs.id, runMpcId));
}

/** How each code reads in a shortfall reason: "Found 3 of 10: 6 outside the area, 4 without a verified email". */
const SHORTFALL_TEXT: Record<DropCode | NeedsCode | typeof PROSPECTED_OUTCOME, string> = {
  do_not_contact: "on the do-not-contact list",
  recruiting_firm: "recruiting firms",
  mpc_excluded_company: "excluded for this candidate",
  confidential_employer: "matching a confidential employer",
  existing_client: "already clients",
  already_pitched_for_mpc: "already pitched for this candidate",
  rejected_before: "rejected this candidate before",
  taken_by_higher_priority: "taken by a higher-priority MPC today",
  already_prospected: "already prospected for this candidate",
  location: "outside the area",
  license_region: "needing a license in an excluded region",
  employer_type: "the wrong employer type",
  overqualified: "asking for less experience",
  pay_below_floor: "paying below the floor",
  suppressed: "with a suppressed contact",
  freemail_domain: "with only a free-mail address",
  no_decision_maker: "without a decision maker",
  no_verified_email: "without a verified email",
  posting_unconfirmed: "with an unconfirmed posting",
  posting_stale: "with a stale posting",
  posting_gone: "with a posting that went away",
  fit_unestablished: "without an established fit",
  provider_failing: "not looked up because the data provider key is failing",
  preview_no_lookup: "not looked up in a preview",
  budget_reached: "not looked up because the monthly budget was reached",
};

type ShortfallCode = keyof typeof SHORTFALL_TEXT;
const isShortfallCode = (c: string): c is ShortfallCode => c in SHORTFALL_TEXT;

/** "Found 3 of 10: 6 outside the area, 4 without a verified email. <discovery note>" */
export function shortfallReason(found: number, target: number, codeCounts: Map<string, number>, note: string | null): string {
  const parts = [...codeCounts.entries()]
    .filter(([c, n]) => n > 0 && isShortfallCode(c))
    .sort((x, y) => y[1] - x[1])
    .map(([c, n]) => `${n} ${SHORTFALL_TEXT[c as ShortfallCode]}`);
  let text = `Found ${found} of ${target}`;
  if (parts.length > 0) text += `: ${parts.join(", ")}`;
  const cleanNote = note?.replace(/\s*—\s*/g, ", ").trim();
  if (cleanNote) text += `. ${cleanNote}`;
  return text;
}

export type RunSummary = {
  target: number;
  found: number;
  clean: number;
  flagged: number;
  needsResearch: number;
  dropped: number;
  apolloMatches: number;
  aiCostUsd: number;
};

/**
 * Finishes a run once: writes each run MPC's shortfall reason and final count, updates the empty
 * streak (daily runs that ran to completion only; a preview never touches it), and writes the
 * summary. Final counts come from prospect rows: research_run_mpcs.found also counts in-flight
 * reservations while the run is going. A second call does nothing.
 */
export async function finishRun(agencyId: string, runId: string): Promise<void> {
  await withAgency(agencyId, async (tx) => {
    const claimed = await tx
      .update(researchRuns)
      .set({
        finishedAt: new Date(),
        status: sql`case when ${researchRuns.status} = 'running' then 'done'::research_run_status else ${researchRuns.status} end`,
        updatedAt: new Date(),
      })
      .where(and(eq(researchRuns.id, runId), isNull(researchRuns.finishedAt)))
      .returning({ kind: researchRuns.kind, status: researchRuns.status, startedAt: researchRuns.startedAt });
    const run = claimed[0];
    if (!run) return;

    const runMpcRows = await tx.select().from(researchRunMpcs).where(eq(researchRunMpcs.runId, runId));
    const prospectRows = await tx
      .select({ mpcId: prospects.mpcId, bucket: prospects.bucket, codes: prospects.codes })
      .from(prospects)
      .where(eq(prospects.runId, runId));
    const preDropped = await tx
      .select({ mpcId: researchCandidates.mpcId, outcome: researchCandidates.outcome, n: count() })
      .from(researchCandidates)
      .where(and(eq(researchCandidates.runId, runId), inArray(researchCandidates.outcome, PRE_RESEARCH_DROPS)))
      .groupBy(researchCandidates.mpcId, researchCandidates.outcome);

    const summary: RunSummary = { target: 0, found: 0, clean: 0, flagged: 0, needsResearch: 0, dropped: 0, apolloMatches: 0, aiCostUsd: 0 };
    for (const rm of runMpcRows) {
      const mine = prospectRows.filter((p) => p.mpcId === rm.mpcId);
      const clean = mine.filter((p) => p.bucket === "clean").length;
      const flagged = mine.filter((p) => p.bucket === "flagged").length;
      const found = clean + flagged;
      const preN = (outcome: string) => preDropped.find((t) => t.mpcId === rm.mpcId && t.outcome === outcome)?.n ?? 0;
      const takenN = preN(TAKEN_OUTCOME);
      const prospectedN = preN(PROSPECTED_OUTCOME);
      summary.target += rm.target;
      summary.found += found;
      summary.clean += clean;
      summary.flagged += flagged;
      summary.needsResearch += mine.filter((p) => p.bucket === "needs_research").length;
      summary.dropped += mine.filter((p) => p.bucket === "drop").length + takenN + prospectedN;

      // A reason set earlier (budget reached, discovery failed) is kept.
      let reason = rm.shortfallReason;
      if (reason === null && found < rm.target) {
        const counts = new Map<string, number>();
        for (const p of mine) {
          if (p.bucket === "clean" || p.bucket === "flagged") continue;
          for (const c of new Set(p.codes)) counts.set(c, (counts.get(c) ?? 0) + 1);
        }
        if (takenN > 0) counts.set(TAKEN_OUTCOME, takenN);
        if (prospectedN > 0) counts.set(PROSPECTED_OUTCOME, prospectedN);
        reason = shortfallReason(found, rm.target, counts, rm.discoveryNote);
      }
      await tx
        .update(researchRunMpcs)
        .set({ status: "done", found, shortfallReason: reason, leasedUntil: null, updatedAt: new Date() })
        .where(eq(researchRunMpcs.id, rm.id));

      // Exhausted: EXHAUSTED_AFTER daily runs in a row found no new qualified company for an MPC
      // that had a target. A run cut short, or an MPC closed early, says nothing about the market.
      // Prospects that were never looked up (key failing, budget reached) say nothing about the market either.
      const blocked = mine.some((p) => p.codes.includes("provider_failing") || p.codes.includes("budget_reached"));
      if (run.kind === "daily" && run.status === "done" && rm.target > 0 && rm.shortfallReason === null && !(found === 0 && blocked)) {
        if (found > 0) {
          await tx.update(mpcs).set({ researchEmptyStreak: 0, updatedAt: new Date() }).where(eq(mpcs.id, rm.mpcId));
        } else {
          await tx
            .update(mpcs)
            .set({
              researchEmptyStreak: sql`${mpcs.researchEmptyStreak} + 1`,
              exhaustedAt: sql`case when ${mpcs.researchEmptyStreak} + 1 >= ${EXHAUSTED_AFTER} then coalesce(${mpcs.exhaustedAt}, now()) else ${mpcs.exhaustedAt} end`,
              updatedAt: new Date(),
            })
            .where(eq(mpcs.id, rm.mpcId));
        }
      }
    }

    const [matches] = await tx
      .select({ n: count() })
      .from(providerUsage)
      .where(and(eq(providerUsage.runId, runId), eq(providerUsage.operation, "match")));
    summary.apolloMatches = matches?.n ?? 0;
    // ai_usage rows carry no run id, so the run's AI cost is its owners' research usage since it started.
    const owners = [...new Set(runMpcRows.map((r) => r.ownerUserId))];
    if (owners.length > 0) {
      const usage = await tx
        .select({
          model: aiUsage.model,
          inputTokens: sql<number>`coalesce(sum(${aiUsage.inputTokens}), 0)`.mapWith(Number),
          outputTokens: sql<number>`coalesce(sum(${aiUsage.outputTokens}), 0)`.mapWith(Number),
          webSearches: sql<number>`coalesce(sum(${aiUsage.webSearches}), 0)`.mapWith(Number),
        })
        .from(aiUsage)
        .where(
          and(
            inArray(aiUsage.userId, owners),
            inArray(aiUsage.purpose, ["research_discovery", "research_contact"]),
            gte(aiUsage.createdAt, run.startedAt),
          ),
        )
        .groupBy(aiUsage.model);
      let cost = 0;
      for (const u of usage) if (u.model in PRICES) cost += costUsd(u.model as ModelId, u);
      summary.aiCostUsd = Math.round(cost * 100) / 100;
    }
    await tx.update(researchRuns).set({ summary, updatedAt: new Date() }).where(eq(researchRuns.id, runId));
  });
}
