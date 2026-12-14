import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  aiUsage,
  companies,
  companyDomains,
  contacts,
  mpcs,
  prospects,
  providerUsage,
  researchCandidates,
  researchLog,
  researchRunMpcs,
  researchRuns,
} from "@/db/schema";
import { MODELS, PRICES, WEB_SEARCH_USD_PER_1000 } from "@/lib/ai/models";
import { auditLog, campaignResearch, mpcResearch, runDetail, usageSummary } from "@/lib/research/queries";
import { membersOf, type MemberFixtures } from "../helpers/as-member";
import { asOwner, createTestDb, seedAgencies, type SeededAgency, type TestDb } from "../helpers/test-db";

// Monday 2026-12-14 10:00 in Phoenix (UTC-7 all year).
const NOW = new Date("2026-12-14T17:00:00Z");
const TODAY = "2026-12-14";

let db: TestDb;
let close: (() => Promise<void>) | undefined;
let a: SeededAgency;
let f: MemberFixtures;

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = t.close;
  [a] = await seedAgencies(db, 1);
  f = membersOf(a);
});

afterEach(async () => {
  await close?.();
  close = undefined;
});

const owner = <T>(fn: (tx: Parameters<Parameters<typeof asOwner>[1]>[0]) => Promise<T>) => asOwner(db, fn);

async function seedMpc(ownerUserId: string, headlineRole = "Litigation Associate") {
  return owner(async (tx) => {
    const [m] = await tx
      .insert(mpcs)
      .values({ agencyId: a.id, ownerUserId, headlineRole, location: "Phoenix, AZ" })
      .returning();
    return m.id;
  });
}

async function seedRun(mpcIds: { id: string; owner: string }[], over: Partial<typeof researchRuns.$inferInsert> = {}) {
  return owner(async (tx) => {
    const [r] = await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: TODAY, ...over }).returning();
    for (const m of mpcIds) {
      await tx.insert(researchRunMpcs).values({ agencyId: a.id, runId: r.id, mpcId: m.id, ownerUserId: m.owner, target: 10 });
    }
    return r.id;
  });
}

let n = 0;
async function seedProspect(runId: string, mpcId: string, over: Partial<typeof prospects.$inferInsert> = {}) {
  return owner(async (tx) => {
    const i = ++n;
    const [c] = await tx.insert(companies).values({ agencyId: a.id, name: `Sample Firm ${i}` }).returning();
    await tx.insert(companyDomains).values({ agencyId: a.id, companyId: c.id, domain: `firm${i}.example.com` });
    const [ct] = await tx
      .insert(contacts)
      .values({ agencyId: a.id, email: `partner${i}@firm${i}.example.com`, companyId: c.id, name: `Pat Sample ${i}`, title: "Managing Partner" })
      .returning();
    const [p] = await tx
      .insert(prospects)
      .values({
        agencyId: a.id,
        runId,
        mpcId,
        companyId: c.id,
        contactId: ct.id,
        kind: "speculative",
        bucket: "clean",
        scoreTotal: 5,
        emailTier: "T1",
        whyCompany: "Handles the same insurance defense work the candidate has done.",
        createdAt: NOW,
        ...over,
      })
      .returning();
    return p.id;
  });
}

describe("auditLog", () => {
  test("auditLog is refused for recruiters", async () => {
    const mpcId = await seedMpc(a.recruiterId);
    const runId = await seedRun([{ id: mpcId, owner: a.recruiterId }]);
    await owner((tx) => tx.insert(researchLog).values({ agencyId: a.id, runId, mpcId, step: "discovery", input: { segments: ["x"] } }));
    expect(await auditLog(f.recA, runId)).toBeNull();
    const page = await auditLog(f.admin, runId);
    expect(page?.rows).toHaveLength(1);
    expect(page?.rows[0]).toMatchObject({ step: "discovery", mpcHeadline: "Litigation Associate", input: { segments: ["x"] } });
  });

  test("pages 100 rows at a time, oldest first", async () => {
    const mpcId = await seedMpc(a.recruiterId);
    const runId = await seedRun([{ id: mpcId, owner: a.recruiterId }]);
    await owner((tx) =>
      tx.insert(researchLog).values(
        Array.from({ length: 150 }, (_, i) => ({
          agencyId: a.id,
          runId,
          mpcId,
          step: "posting",
          input: { i },
          createdAt: new Date(NOW.getTime() + i * 1000),
        })),
      ),
    );
    const p1 = await auditLog(f.owner, runId, 1);
    const p2 = await auditLog(f.owner, runId, 2);
    expect(p1).toMatchObject({ total: 150, pages: 2, page: 1, run: { kind: "daily", runDate: TODAY } });
    expect(p1!.rows).toHaveLength(100);
    expect(p1!.rows[0]!.input).toEqual({ i: 0 });
    expect(p2!.rows).toHaveLength(50);
    expect(p2!.rows[0]!.input).toEqual({ i: 100 });
  });
});

describe("runDetail", () => {
  test("runDetail orders prospects advertised first then by score", async () => {
    const mpcId = await seedMpc(a.recruiterId);
    const runId = await seedRun([{ id: mpcId, owner: a.recruiterId }]);
    const spec7 = await seedProspect(runId, mpcId, { kind: "speculative", scoreTotal: 7 });
    const adv3 = await seedProspect(runId, mpcId, { kind: "advertised", scoreTotal: 3, bucket: "flagged", codes: ["weak_email_tier"] });
    const spec9 = await seedProspect(runId, mpcId, { kind: "speculative", scoreTotal: 9 });
    const adv8 = await seedProspect(runId, mpcId, { kind: "advertised", scoreTotal: 8 });
    const needs = await seedProspect(runId, mpcId, { bucket: "needs_research", codes: ["no_verified_email"], scoreTotal: 4 });
    await seedProspect(runId, mpcId, { bucket: "drop", codes: ["location"], scoreTotal: null });

    const d = await runDetail(f.owner, runId);
    expect(d!.prospects.map((p) => p.id)).toEqual([adv8, adv3, spec9, spec7]);
    expect(d!.needsResearch.map((p) => p.id)).toEqual([needs]);
    expect(d!.mpcs[0]).toMatchObject({ target: 10, found: 4, clean: 3, flagged: 1, needsResearch: 1, dropped: 1 });
    expect(d!.run).toMatchObject({ found: 4, target: 10, shortfallMpcs: 1 });
    expect(d!.prospects[0]).toMatchObject({ companyName: expect.stringMatching(/^Sample Firm/), contactTitle: "Managing Partner", emailTier: "T1" });
  });

  test("contact emails show only for the MPC's owner and managers; Mine limits to own MPCs", async () => {
    const mine = await seedMpc(a.recruiterId, "Mine");
    const theirs = await seedMpc(a.recruiter2Id, "Theirs");
    const runId = await seedRun([
      { id: mine, owner: a.recruiterId },
      { id: theirs, owner: a.recruiter2Id },
    ]);
    await seedProspect(runId, mine);
    await seedProspect(runId, theirs);

    const team = await runDetail(f.recA, runId, "team");
    expect(team!.prospects).toHaveLength(2);
    expect(team!.prospects.find((p) => p.mpcId === mine)!.contactEmail).toMatch(/@firm\d+\.example\.com$/);
    expect(team!.prospects.find((p) => p.mpcId === theirs)!.contactEmail).toBeNull();

    const own = await runDetail(f.recA, runId);
    expect(own!.mpcs.map((m) => m.headline)).toEqual(["Mine"]);
    expect(own!.prospects).toHaveLength(1);

    const manager = await runDetail(f.admin, runId);
    expect(manager!.prospects.every((p) => p.contactEmail !== null)).toBe(true);
  });

  test("lists failed candidates with their reason", async () => {
    const mpcId = await seedMpc(a.recruiterId);
    const runId = await seedRun([{ id: mpcId, owner: a.recruiterId }]);
    await owner(async (tx) => {
      const [rm] = await tx.select().from(researchRunMpcs);
      await tx.insert(researchCandidates).values({
        agencyId: a.id,
        runId,
        runMpcId: rm.id,
        mpcId,
        companyName: "Broken Firm",
        domain: "broken.example.com",
        kind: "speculative",
        discovered: {},
        status: "failed",
        lastError: "Research stopped before this company was finished",
      });
    });
    const d = await runDetail(f.owner, runId);
    expect(d!.failures).toEqual([
      expect.objectContaining({ companyName: "Broken Firm", reason: "Research stopped before this company was finished" }),
    ]);
  });
});

describe("usageSummary", () => {
  test("usageSummary groups by recruiter and month", async () => {
    const usage = (userId: string, createdAt: Date, inputTokens: number, webSearches = 0) => ({
      agencyId: a.id,
      userId,
      purpose: "research_discovery" as const,
      model: MODELS.bulk,
      inputTokens,
      outputTokens: 0,
      webSearches,
      createdAt,
    });
    await owner(async (tx) => {
      await tx.insert(aiUsage).values([
        usage(a.recruiterId, new Date("2026-12-02T17:00:00Z"), 1_000_000, 10),
        usage(a.recruiterId, new Date("2026-12-14T16:00:00Z"), 1_000_000, 5),
        // Last month (Nov 30 in Phoenix, already Dec 1 in UTC): not counted.
        usage(a.recruiterId, new Date("2026-12-01T05:00:00Z"), 50_000_000, 100),
        usage(a.recruiter2Id, new Date("2026-12-10T17:00:00Z"), 2_000_000, 0),
      ]);
      await tx.insert(providerUsage).values([
        { agencyId: a.id, userId: a.recruiterId, provider: "apollo", operation: "match", credits: 1, createdAt: new Date("2026-12-14T15:00:00Z") },
        { agencyId: a.id, userId: a.recruiterId, provider: "apollo", operation: "match", credits: 1, createdAt: new Date("2026-12-03T15:00:00Z") },
        { agencyId: a.id, userId: a.recruiterId, provider: "apollo", operation: "search", credits: 0, createdAt: new Date("2026-12-14T15:00:00Z") },
        { agencyId: a.id, userId: a.recruiter2Id, provider: "apollo", operation: "match", credits: 1, createdAt: new Date("2026-11-20T15:00:00Z") },
      ]);
    });
    const mpcId = await seedMpc(a.recruiterId);
    const runId = await seedRun([{ id: mpcId, owner: a.recruiterId }]);
    await seedProspect(runId, mpcId);
    await seedProspect(runId, mpcId, { bucket: "flagged" });
    await seedProspect(runId, mpcId, { bucket: "needs_research" });

    expect(await usageSummary(f.recA, NOW)).toBeNull();
    const s = await usageSummary(f.owner, NOW);
    const recA = s!.rows.find((r) => r.userId === a.recruiterId)!;
    const recB = s!.rows.find((r) => r.userId === a.recruiter2Id)!;
    const haikuIn = PRICES[MODELS.bulk].inputPerMTok;
    expect(recA.aiCostUsd).toBeCloseTo(2 * haikuIn + 15 * (WEB_SEARCH_USD_PER_1000 / 1000), 2);
    expect(recA.webSearches).toBe(15);
    expect(recA.apolloMatchesToday).toBe(1);
    expect(recA.apolloMatchesMonth).toBe(2);
    expect(recA.prospectsMonth).toBe(2);
    expect(recA.costPerProspectUsd).toBeCloseTo(recA.aiCostUsd / 2, 1);
    expect(recB.aiCostUsd).toBeCloseTo(2 * haikuIn, 2);
    expect(recB.apolloMatchesMonth).toBe(0);
    expect(recB.costPerProspectUsd).toBeNull();
    expect(s!.total.apolloMatchesMonth).toBe(2);
  });
});

describe("campaignResearch and mpcResearch", () => {
  test("campaign research counts today's Apollo lookups and exhausted MPCs", async () => {
    const mpcId = await seedMpc(a.recruiterId);
    await owner(async (tx) => {
      await tx.update(mpcs).set({ exhaustedAt: NOW });
      await tx.insert(providerUsage).values([
        { agencyId: a.id, userId: a.recruiterId, provider: "apollo", operation: "match", credits: 1, createdAt: new Date("2026-12-14T15:00:00Z") },
        { agencyId: a.id, userId: a.recruiterId, provider: "apollo", operation: "match", credits: 1, createdAt: new Date("2026-12-13T15:00:00Z") },
      ]);
    });
    const runId = await seedRun([{ id: mpcId, owner: a.recruiterId }]);
    await seedProspect(runId, mpcId);
    const c = await campaignResearch(f.recA, NOW);
    expect(c.apolloLookupsToday).toBe(1);
    expect(c.exhausted).toEqual([{ id: mpcId, headline: "Litigation Associate" }]);
    expect(c.run).toMatchObject({ id: runId, found: 1, target: 10 });
  });

  test("mpc research shows the last daily result and the latest preview", async () => {
    const mpcId = await seedMpc(a.recruiterId);
    const daily = await seedRun([{ id: mpcId, owner: a.recruiterId }]);
    await seedProspect(daily, mpcId);
    const preview = await seedRun([{ id: mpcId, owner: a.recruiterId }], { kind: "preview", paidLookups: false, startedBy: a.recruiterId });
    await seedProspect(preview, mpcId, { bucket: "needs_research", codes: ["preview_no_lookup"] });
    await seedProspect(preview, mpcId, { bucket: "drop", codes: ["location"] });

    const v = await mpcResearch(f.recA, mpcId, NOW);
    expect(v!.lastDaily).toMatchObject({ runId: daily, found: 1, target: 10, isToday: true });
    expect(v!.preview!.runId).toBe(preview);
    expect(v!.preview!.prospects).toHaveLength(1);
    expect(v!.previewedToday).toBe(true);
    expect(v!.canPreview).toBe(true);
    expect(v!.canEdit).toBe(true);
    const other = await mpcResearch(f.recB, mpcId, NOW);
    expect(other!.canPreview).toBe(false);
    expect(other!.canEdit).toBe(false);
  });
});
