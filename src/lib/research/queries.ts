import { and, asc, count, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { Tx } from "@/db/client";
import {
  aiUsage,
  companies,
  companyDomains,
  contacts,
  memberships,
  mpcs,
  postings,
  prospects,
  providerUsage,
  researchCandidates,
  researchLog,
  researchRunMpcs,
  researchRuns,
  users,
  type EmailTier,
  type ProspectBucket,
  type ProspectKind,
  type ResearchRunKind,
  type ResearchRunStatus,
} from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { costUsd, PRICES, type ModelId } from "@/lib/ai/models";
import { startOfLocalMonth } from "@/lib/ai/usage";
import type { Member } from "@/lib/auth";
import { isUuid } from "@/lib/mpc/queries";
import { mpcTitle } from "@/lib/mpc/schema";
import { can } from "@/lib/permissions";
import { getSettings } from "@/lib/settings/get";
import { orderProspects } from "./rules";
import { localDate, PRE_RESEARCH_DROPS, type RunSummary } from "./run";
import type { Score } from "./types";

/** Views for the research screens. Every reader takes the signed-in member. */

export type Scope = "mine" | "team";

/** Recruiters default to their own MPCs; managers to the whole team. Both can switch. */
export function defaultScope(member: Member): Scope {
  return member.role === "recruiter" ? "mine" : "team";
}

export type BucketCounts = { target: number; found: number; clean: number; flagged: number; needsResearch: number; dropped: number };

export type RunView = BucketCounts & {
  id: string;
  kind: ResearchRunKind;
  runDate: string;
  status: ResearchRunStatus;
  stopReason: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  paidLookups: boolean;
  /** Run MPCs that found fewer than their target. */
  shortfallMpcs: number;
  apolloMatches: number;
  /** Estimated AI and web search cost, written when the run finishes. */
  aiCostUsd: number | null;
};

export type RunMpcView = BucketCounts & {
  mpcId: string;
  headline: string;
  ownerName: string;
  isMine: boolean;
  shortfallReason: string | null;
  exhausted: boolean;
  done: boolean;
};

export type ProspectView = {
  id: string;
  mpcId: string;
  mpcHeadline: string;
  kind: ProspectKind;
  bucket: ProspectBucket;
  companyName: string;
  domain: string | null;
  contactName: string | null;
  contactTitle: string | null;
  /** Only for the MPC's owner and managers. */
  contactEmail: string | null;
  emailTier: EmailTier | null;
  codes: string[];
  infos: string[];
  score: Score | null;
  scoreTotal: number;
  whyCompany: string;
  whyPerson: string | null;
  postingUrl: string | null;
  postingTitle: string | null;
};

export type FailureView = {
  candidateId: string;
  runId: string;
  mpcId: string;
  mpcHeadline: string;
  companyName: string;
  domain: string;
  reason: string;
  at: Date;
};

const emptyCounts = (): BucketCounts => ({ target: 0, found: 0, clean: 0, flagged: 0, needsResearch: 0, dropped: 0 });

/** Per-MPC bucket counts of runs, from prospect rows (research_run_mpcs.found includes in-flight reservations). */
async function countsByRunMpc(tx: Tx, runIds: string[]): Promise<Map<string, BucketCounts>> {
  const out = new Map<string, BucketCounts>();
  if (runIds.length === 0) return out;
  const key = (runId: string, mpcId: string) => `${runId}:${mpcId}`;
  const get = (runId: string, mpcId: string) => {
    const k = key(runId, mpcId);
    let c = out.get(k);
    if (!c) {
      c = emptyCounts();
      out.set(k, c);
    }
    return c;
  };
  const targets = await tx
    .select({ runId: researchRunMpcs.runId, mpcId: researchRunMpcs.mpcId, target: researchRunMpcs.target })
    .from(researchRunMpcs)
    .where(inArray(researchRunMpcs.runId, runIds));
  for (const t of targets) get(t.runId, t.mpcId).target = t.target;
  const buckets = await tx
    .select({ runId: prospects.runId, mpcId: prospects.mpcId, bucket: prospects.bucket, n: count() })
    .from(prospects)
    .where(inArray(prospects.runId, runIds))
    .groupBy(prospects.runId, prospects.mpcId, prospects.bucket);
  for (const b of buckets) {
    const c = get(b.runId, b.mpcId);
    if (b.bucket === "clean") c.clean += b.n;
    else if (b.bucket === "flagged") c.flagged += b.n;
    else if (b.bucket === "needs_research") c.needsResearch += b.n;
    else c.dropped += b.n;
  }
  const taken = await tx
    .select({ runId: researchCandidates.runId, mpcId: researchCandidates.mpcId, n: count() })
    .from(researchCandidates)
    .where(and(inArray(researchCandidates.runId, runIds), inArray(researchCandidates.outcome, PRE_RESEARCH_DROPS)))
    .groupBy(researchCandidates.runId, researchCandidates.mpcId);
  for (const t of taken) get(t.runId, t.mpcId).dropped += t.n;
  for (const c of out.values()) c.found = c.clean + c.flagged;
  return out;
}

type RunRow = typeof researchRuns.$inferSelect;

async function toRunViews(tx: Tx, rows: RunRow[], mpcFilter?: (mpcId: string) => boolean): Promise<RunView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const counts = await countsByRunMpc(tx, ids);
  const matches = await tx
    .select({ runId: providerUsage.runId, n: count() })
    .from(providerUsage)
    .where(and(inArray(providerUsage.runId, ids), eq(providerUsage.operation, "match")))
    .groupBy(providerUsage.runId);
  return rows.map((r) => {
    const total = emptyCounts();
    let shortfallMpcs = 0;
    for (const [k, c] of counts) {
      const [runId, mpcId] = k.split(":") as [string, string];
      if (runId !== r.id || (mpcFilter && !mpcFilter(mpcId))) continue;
      total.target += c.target;
      total.found += c.found;
      total.clean += c.clean;
      total.flagged += c.flagged;
      total.needsResearch += c.needsResearch;
      total.dropped += c.dropped;
      if (c.found < c.target) shortfallMpcs += 1;
    }
    const summary = r.summary as RunSummary | null;
    return {
      id: r.id,
      kind: r.kind,
      runDate: r.runDate,
      status: r.status,
      stopReason: r.stopReason,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      paidLookups: r.paidLookups,
      ...total,
      shortfallMpcs,
      apolloMatches: matches.find((m) => m.runId === r.id)?.n ?? 0,
      aiCostUsd: typeof summary?.aiCostUsd === "number" ? summary.aiCostUsd : null,
    };
  });
}

/** The newest daily run of the member's agency, or null before the first one. */
export async function latestDailyRun(member: Member): Promise<RunView | null> {
  return withAgency(member.agencyId, async (tx) => {
    const rows = await tx
      .select()
      .from(researchRuns)
      .where(eq(researchRuns.kind, "daily"))
      .orderBy(desc(researchRuns.runDate), desc(researchRuns.startedAt))
      .limit(1);
    const [view] = await toRunViews(tx, rows);
    return view ?? null;
  });
}

/** The newest daily runs, newest first, for the run picker. */
export async function listRuns(member: Member, limit = 14): Promise<RunView[]> {
  return withAgency(member.agencyId, async (tx) => {
    const rows = await tx
      .select()
      .from(researchRuns)
      .where(eq(researchRuns.kind, "daily"))
      .orderBy(desc(researchRuns.runDate), desc(researchRuns.startedAt))
      .limit(Math.max(1, Math.min(limit, 60)));
    return toRunViews(tx, rows);
  });
}

const safeUrl = (url: string | null): string | null => (url && /^https:\/\//i.test(url) ? url : null);

/** Prospect rows of runs, with company, contact and posting. Emails only where the member may edit the MPC. */
async function loadProspects(tx: Tx, member: Member, where: ReturnType<typeof and>): Promise<ProspectView[]> {
  const rows = await tx
    .select({
      id: prospects.id,
      mpcId: prospects.mpcId,
      mpcHeadline: mpcs.headlineRole,
      mpcOwner: mpcs.ownerUserId,
      kind: prospects.kind,
      bucket: prospects.bucket,
      companyId: prospects.companyId,
      companyName: companies.name,
      contactName: contacts.name,
      contactTitle: contacts.title,
      contactEmail: contacts.email,
      emailTier: prospects.emailTier,
      codes: prospects.codes,
      infos: prospects.infos,
      score: prospects.score,
      scoreTotal: prospects.scoreTotal,
      whyCompany: prospects.whyCompany,
      whyPerson: prospects.whyPerson,
      postingUrl: postings.url,
      postingTitle: postings.title,
    })
    .from(prospects)
    .innerJoin(mpcs, eq(mpcs.id, prospects.mpcId))
    .innerJoin(companies, eq(companies.id, prospects.companyId))
    .leftJoin(contacts, eq(contacts.id, prospects.contactId))
    .leftJoin(postings, eq(postings.id, prospects.postingId))
    .where(where)
    .orderBy(asc(prospects.createdAt), asc(prospects.id));
  const companyIds = [...new Set(rows.map((r) => r.companyId))];
  const domains =
    companyIds.length === 0
      ? []
      : await tx
          .select({ companyId: companyDomains.companyId, domain: companyDomains.domain })
          .from(companyDomains)
          .where(inArray(companyDomains.companyId, companyIds))
          .orderBy(asc(companyDomains.domain));
  return rows.map((r) => ({
    id: r.id,
    mpcId: r.mpcId,
    mpcHeadline: mpcTitle(r.mpcHeadline),
    kind: r.kind,
    bucket: r.bucket,
    companyName: r.companyName,
    domain: domains.find((d) => d.companyId === r.companyId)?.domain ?? null,
    contactName: r.contactName,
    contactTitle: r.contactTitle,
    contactEmail: r.contactEmail && can(member, "mpc.edit", { ownerUserId: r.mpcOwner }) ? r.contactEmail : null,
    emailTier: r.emailTier,
    codes: r.codes,
    infos: r.infos,
    score: (r.score as Score | null) ?? null,
    scoreTotal: r.scoreTotal ?? 0,
    whyCompany: r.whyCompany,
    whyPerson: r.whyPerson,
    postingUrl: safeUrl(r.postingUrl),
    postingTitle: r.postingTitle,
  }));
}

/**
 * One run in full: per-MPC counts, sendable prospects in orderProspects order (advertised first,
 * then by score), the Needs research list and the candidates that failed. `scope` "mine" limits it
 * to the member's own MPCs. Null when the run does not exist in the member's agency.
 */
export async function runDetail(
  member: Member,
  runId: string,
  scope: Scope = defaultScope(member),
): Promise<{ run: RunView; mpcs: RunMpcView[]; prospects: ProspectView[]; needsResearch: ProspectView[]; failures: FailureView[] } | null> {
  if (!isUuid(runId)) return null;
  return withAgency(member.agencyId, async (tx) => {
    const [row] = await tx.select().from(researchRuns).where(eq(researchRuns.id, runId));
    if (!row) return null;
    const runMpcRows = await tx
      .select({
        mpcId: researchRunMpcs.mpcId,
        ownerUserId: researchRunMpcs.ownerUserId,
        ownerName: users.name,
        headline: mpcs.headlineRole,
        exhaustedAt: mpcs.exhaustedAt,
        status: researchRunMpcs.status,
        shortfallReason: researchRunMpcs.shortfallReason,
        createdAt: researchRunMpcs.createdAt,
      })
      .from(researchRunMpcs)
      .innerJoin(mpcs, eq(mpcs.id, researchRunMpcs.mpcId))
      .innerJoin(users, eq(users.id, researchRunMpcs.ownerUserId))
      .where(eq(researchRunMpcs.runId, runId))
      .orderBy(asc(mpcs.headlineRole), asc(researchRunMpcs.createdAt));
    const inScope = (ownerUserId: string) => scope === "team" || ownerUserId === member.userId;
    const shown = runMpcRows.filter((r) => inScope(r.ownerUserId));
    const shownIds = new Set(shown.map((r) => r.mpcId));
    const [run] = await toRunViews(tx, [row], (mpcId) => shownIds.has(mpcId));
    const counts = await countsByRunMpc(tx, [runId]);
    const mpcViews: RunMpcView[] = shown.map((r) => ({
      ...(counts.get(`${runId}:${r.mpcId}`) ?? emptyCounts()),
      mpcId: r.mpcId,
      headline: mpcTitle(r.headline),
      ownerName: r.ownerName,
      isMine: r.ownerUserId === member.userId,
      // A preview's shortfall only says that nothing was looked up, which is what a preview is.
      shortfallReason: row.kind === "preview" ? null : r.shortfallReason,
      exhausted: r.exhaustedAt !== null,
      done: r.status === "done",
    }));

    const all = shownIds.size === 0 ? [] : await loadProspects(tx, member, and(eq(prospects.runId, runId), inArray(prospects.mpcId, [...shownIds])));
    const failures = shownIds.size === 0 ? [] : await loadFailures(tx, and(eq(researchCandidates.runId, runId), inArray(researchCandidates.mpcId, [...shownIds])));
    return {
      run: run!,
      mpcs: mpcViews,
      prospects: orderProspects(all.filter((p) => p.bucket === "clean" || p.bucket === "flagged")),
      needsResearch: orderProspects(all.filter((p) => p.bucket === "needs_research")),
      failures,
    };
  });
}

async function loadFailures(tx: Tx, where: ReturnType<typeof and>, limit = 100): Promise<FailureView[]> {
  const rows = await tx
    .select({
      candidateId: researchCandidates.id,
      runId: researchCandidates.runId,
      mpcId: researchCandidates.mpcId,
      mpcHeadline: mpcs.headlineRole,
      companyName: researchCandidates.companyName,
      domain: researchCandidates.domain,
      reason: researchCandidates.lastError,
      at: researchCandidates.updatedAt,
    })
    .from(researchCandidates)
    .innerJoin(mpcs, eq(mpcs.id, researchCandidates.mpcId))
    .where(and(where, eq(researchCandidates.status, "failed")))
    .orderBy(desc(researchCandidates.updatedAt))
    .limit(limit);
  return rows.map((r) => ({
    ...r,
    mpcHeadline: mpcTitle(r.mpcHeadline),
    reason: r.reason?.trim() || "Research did not finish for this company",
  }));
}

/** Candidates that failed in the last 7 days of runs, newest first, for the Campaign tab's Errors section. */
export async function recentFailures(member: Member, now = new Date(), limit = 20): Promise<FailureView[]> {
  const since = new Date(now.getTime() - 7 * 86_400_000);
  return withAgency(member.agencyId, (tx) => loadFailures(tx, and(gte(researchCandidates.updatedAt, since)), limit));
}

export type CampaignResearch = {
  run: RunView | null;
  exhausted: { id: string; headline: string }[];
  apolloLookupsToday: number;
};

/** The Campaign tab's Research section: the latest daily run, exhausted MPCs and Apollo email lookups today. */
export async function campaignResearch(member: Member, now = new Date()): Promise<CampaignResearch> {
  const settings = await getSettings(member.agencyId);
  const today = localDate(now, settings.timeZone);
  const run = await latestDailyRun(member);
  return withAgency(member.agencyId, async (tx) => {
    const exhausted = await tx
      .select({ id: mpcs.id, headline: mpcs.headlineRole })
      .from(mpcs)
      .where(and(isNotNull(mpcs.exhaustedAt), inArray(mpcs.status, ["active", "paused"])))
      .orderBy(asc(mpcs.headlineRole));
    const [lookups] = await tx
      .select({ n: count() })
      .from(providerUsage)
      .where(
        and(
          eq(providerUsage.operation, "match"),
          sql`(${providerUsage.createdAt} at time zone ${settings.timeZone})::date = ${today}::date`,
        ),
      );
    return {
      run,
      exhausted: exhausted.map((e) => ({ id: e.id, headline: mpcTitle(e.headline) })),
      apolloLookupsToday: lookups?.n ?? 0,
    };
  });
}

export const AUDIT_PAGE_SIZE = 100;

export type AuditRow = {
  id: string;
  at: Date;
  step: string;
  mpcHeadline: string | null;
  companyName: string | null;
  error: string | null;
  input: unknown;
  output: unknown;
};

/** One page (100 rows, oldest first) of a run's audit log. Owners and Admins only: null for anyone else. */
export async function auditLog(
  member: Member,
  runId: string,
  page = 1,
): Promise<{ rows: AuditRow[]; page: number; pages: number; total: number; run: { kind: ResearchRunKind; runDate: string } } | null> {
  if (!can(member, "research.audit")) return null;
  if (!isUuid(runId)) return null;
  const p = Number.isInteger(page) && page > 0 ? page : 1;
  return withAgency(member.agencyId, async (tx) => {
    const [run] = await tx
      .select({ kind: researchRuns.kind, runDate: researchRuns.runDate })
      .from(researchRuns)
      .where(eq(researchRuns.id, runId));
    if (!run) return null;
    const [total] = await tx.select({ n: count() }).from(researchLog).where(eq(researchLog.runId, runId));
    const rows = await tx
      .select({
        id: researchLog.id,
        at: researchLog.createdAt,
        step: researchLog.step,
        mpcHeadline: mpcs.headlineRole,
        hasMpc: researchLog.mpcId,
        companyName: researchCandidates.companyName,
        error: researchLog.error,
        input: researchLog.input,
        output: researchLog.output,
      })
      .from(researchLog)
      .leftJoin(mpcs, eq(mpcs.id, researchLog.mpcId))
      .leftJoin(researchCandidates, eq(researchCandidates.id, researchLog.candidateId))
      .where(eq(researchLog.runId, runId))
      .orderBy(asc(researchLog.createdAt), asc(researchLog.id))
      .limit(AUDIT_PAGE_SIZE)
      .offset((p - 1) * AUDIT_PAGE_SIZE);
    const n = total?.n ?? 0;
    return {
      rows: rows.map((r) => ({
        id: r.id,
        at: r.at,
        step: r.step,
        mpcHeadline: r.hasMpc ? mpcTitle(r.mpcHeadline) : null,
        companyName: r.companyName,
        error: r.error,
        input: r.input,
        output: r.output,
      })),
      run,
      page: p,
      pages: Math.max(1, Math.ceil(n / AUDIT_PAGE_SIZE)),
      total: n,
    };
  });
}

export type UsageRow = {
  userId: string;
  name: string;
  aiCostUsd: number;
  webSearches: number;
  apolloMatchesToday: number;
  apolloMatchesMonth: number;
  prospectsMonth: number;
  /** AI cost divided by this month's sendable prospects; null when there are none. */
  costPerProspectUsd: number | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * This month's research usage per recruiter (every active member, plus anyone with usage this
 * month): estimated AI and web search cost, web searches, Apollo email lookups today and this
 * month, and cost per sendable prospect. Months and days are the agency's local calendar.
 * Owners and Admins only: null for anyone else.
 */
export async function usageSummary(member: Member, now = new Date()): Promise<{ rows: UsageRow[]; total: UsageRow } | null> {
  if (!can(member, "usage.view")) return null;
  const settings = await getSettings(member.agencyId);
  const tz = settings.timeZone;
  const monthStart = startOfLocalMonth(now, tz);
  const today = localDate(now, tz);
  return withAgency(member.agencyId, async (tx) => {
    const people = await tx
      .select({ userId: memberships.userId, name: users.name, status: memberships.status })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId));
    const ai = await tx
      .select({
        userId: aiUsage.userId,
        model: aiUsage.model,
        inputTokens: sql<number>`coalesce(sum(${aiUsage.inputTokens}), 0)`.mapWith(Number),
        outputTokens: sql<number>`coalesce(sum(${aiUsage.outputTokens}), 0)`.mapWith(Number),
        webSearches: sql<number>`coalesce(sum(${aiUsage.webSearches}), 0)`.mapWith(Number),
      })
      .from(aiUsage)
      .where(and(gte(aiUsage.createdAt, monthStart), sql`${aiUsage.createdAt} <= ${now}`))
      .groupBy(aiUsage.userId, aiUsage.model);
    const apollo = await tx
      .select({
        userId: providerUsage.userId,
        month: count(),
        today: sql<number>`count(*) filter (where (${providerUsage.createdAt} at time zone ${tz})::date = ${today}::date)`.mapWith(Number),
      })
      .from(providerUsage)
      .where(and(eq(providerUsage.operation, "match"), gte(providerUsage.createdAt, monthStart), sql`${providerUsage.createdAt} <= ${now}`))
      .groupBy(providerUsage.userId);
    const found = await tx
      .select({ userId: researchRunMpcs.ownerUserId, n: count() })
      .from(prospects)
      .innerJoin(researchRunMpcs, and(eq(researchRunMpcs.runId, prospects.runId), eq(researchRunMpcs.mpcId, prospects.mpcId)))
      .where(
        and(
          inArray(prospects.bucket, ["clean", "flagged"]),
          gte(prospects.createdAt, monthStart),
          sql`${prospects.createdAt} <= ${now}`,
        ),
      )
      .groupBy(researchRunMpcs.ownerUserId);

    const byUser = new Map<string, UsageRow>();
    const row = (userId: string): UsageRow => {
      let r = byUser.get(userId);
      if (!r) {
        const name = people.find((p) => p.userId === userId)?.name ?? "Former member";
        r = { userId, name, aiCostUsd: 0, webSearches: 0, apolloMatchesToday: 0, apolloMatchesMonth: 0, prospectsMonth: 0, costPerProspectUsd: null };
        byUser.set(userId, r);
      }
      return r;
    };
    for (const p of people) if (p.status === "active") row(p.userId);
    for (const u of ai) {
      const r = row(u.userId);
      if (u.model in PRICES) r.aiCostUsd += costUsd(u.model as ModelId, u);
      r.webSearches += u.webSearches;
    }
    for (const a of apollo) {
      const r = row(a.userId);
      r.apolloMatchesMonth = a.month;
      r.apolloMatchesToday = a.today;
    }
    for (const f of found) row(f.userId).prospectsMonth = f.n;

    const total: UsageRow = { userId: "", name: "Team", aiCostUsd: 0, webSearches: 0, apolloMatchesToday: 0, apolloMatchesMonth: 0, prospectsMonth: 0, costPerProspectUsd: null };
    const rows = [...byUser.values()];
    for (const r of rows) {
      total.aiCostUsd += r.aiCostUsd;
      total.webSearches += r.webSearches;
      total.apolloMatchesToday += r.apolloMatchesToday;
      total.apolloMatchesMonth += r.apolloMatchesMonth;
      total.prospectsMonth += r.prospectsMonth;
      r.costPerProspectUsd = r.prospectsMonth > 0 ? round2(r.aiCostUsd / r.prospectsMonth) : null;
      r.aiCostUsd = round2(r.aiCostUsd);
    }
    total.costPerProspectUsd = total.prospectsMonth > 0 ? round2(total.aiCostUsd / total.prospectsMonth) : null;
    total.aiCostUsd = round2(total.aiCostUsd);
    rows.sort((x, y) => y.aiCostUsd - x.aiCostUsd || x.name.localeCompare(y.name));
    return { rows, total };
  });
}

export type MpcResearchView = {
  lastDaily: (BucketCounts & { runId: string; runDate: string; status: ResearchRunStatus; shortfallReason: string | null; isToday: boolean }) | null;
  exhausted: boolean;
  preview: { runId: string; runDate: string; status: ResearchRunStatus; finished: boolean; prospects: ProspectView[] } | null;
  previewedToday: boolean;
  canPreview: boolean;
  /** The member may edit the MPC's search (owner or manager). */
  canEdit: boolean;
};

/** The MPC page's Research card: last daily result and shortfall, exhausted, and the latest preview's prospects. */
export async function mpcResearch(member: Member, mpcId: string, now = new Date()): Promise<MpcResearchView | null> {
  if (!isUuid(mpcId)) return null;
  const settings = await getSettings(member.agencyId);
  const today = localDate(now, settings.timeZone);
  return withAgency(member.agencyId, async (tx) => {
    const [mpc] = await tx
      .select({ ownerUserId: mpcs.ownerUserId, exhaustedAt: mpcs.exhaustedAt })
      .from(mpcs)
      .where(eq(mpcs.id, mpcId));
    if (!mpc) return null;
    const latest = (kind: ResearchRunKind) =>
      tx
        .select({
          runId: researchRuns.id,
          runDate: researchRuns.runDate,
          status: researchRuns.status,
          shortfallReason: researchRunMpcs.shortfallReason,
        })
        .from(researchRunMpcs)
        .innerJoin(researchRuns, eq(researchRuns.id, researchRunMpcs.runId))
        .where(and(eq(researchRunMpcs.mpcId, mpcId), eq(researchRuns.kind, kind)))
        .orderBy(desc(researchRuns.runDate), desc(researchRuns.startedAt))
        .limit(1);
    const [daily] = await latest("daily");
    const [preview] = await latest("preview");
    const counts = await countsByRunMpc(tx, daily ? [daily.runId] : []);
    const previewRun = preview
      ? (await tx.select({ finishedAt: researchRuns.finishedAt }).from(researchRuns).where(eq(researchRuns.id, preview.runId)))[0]
      : undefined;
    const previewProspects = preview
      ? orderProspects(
          (await loadProspects(tx, member, and(eq(prospects.runId, preview.runId), eq(prospects.mpcId, mpcId)))).filter(
            (p) => p.bucket !== "drop",
          ),
        )
      : [];
    return {
      lastDaily: daily
        ? {
            ...(counts.get(`${daily.runId}:${mpcId}`) ?? emptyCounts()),
            runId: daily.runId,
            runDate: daily.runDate,
            status: daily.status,
            shortfallReason: daily.shortfallReason,
            isToday: daily.runDate === today,
          }
        : null,
      exhausted: mpc.exhaustedAt !== null,
      preview: preview
        ? { runId: preview.runId, runDate: preview.runDate, status: preview.status, finished: previewRun?.finishedAt != null, prospects: previewProspects }
        : null,
      previewedToday: preview?.runDate === today,
      canPreview: can(member, "research.preview", { ownerUserId: mpc.ownerUserId }),
      canEdit: can(member, "mpc.edit", { ownerUserId: mpc.ownerUserId }),
    };
  });
}
