import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agencySettings,
  companies,
  companyDomains,
  inboxes,
  integrationConnections,
  memberships,
  mpcs,
  postings,
  prospects,
  researchCandidates,
  researchRunMpcs,
  researchRuns,
} from "@/db/schema";
import type { ApolloApi } from "@/lib/apollo/client";
import { encryptToken } from "@/lib/google/crypto";
import { updateMpc } from "@/lib/mpc/actions";
import type { DiscoveredCompany } from "@/lib/research/discover";
import { startPreviewRun } from "@/lib/research/preview-action";
import { discoveryLimit, EXHAUSTED_AFTER, ensureDailyRun, finishRun, localDate, localTime, MAX_ATTEMPTS, RECHECK_MIN_MS, recheckPostings, runDiscovery } from "@/lib/research/run";
import { boundedGenerate, CANDIDATE_MIN_MS, DISCOVERY_MIN_MS, runResearchTick } from "@/lib/research/tick";
import { fakeGenerate } from "../helpers/fake-ai";
import type { GenerateFn } from "@/lib/ai/models";
import { asMember, membersOf, type MemberFixtures } from "../helpers/as-member";
import { asOwner, createTestDb, seedAgencies, type SeededAgency, type TestDb } from "../helpers/test-db";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));

const KEY = "apollo-secret-key-run-55x1";
// Monday 2026-12-14. Phoenix is UTC-7 all year.
const MON_0459 = new Date("2026-12-14T11:59:00Z");
const MON_0500 = new Date("2026-12-14T12:00:00Z");
const MON_1000 = new Date("2026-12-14T17:00:00Z");
const MON_1800 = new Date("2026-12-15T01:00:00Z");
const FRI_0500 = new Date("2026-12-18T12:00:00Z");
const TODAY = "2026-12-14";
const FAR = () => Date.now() + 600_000;
const NO_MIN = { discovery: 0, candidate: 0 };
const savedKey = process.env.RGE_TOKEN_KEY;

let db: TestDb;
let close: (() => Promise<void>) | undefined;
let a: SeededAgency;
let f: MemberFixtures;

beforeEach(async () => {
  process.env.RGE_TOKEN_KEY = randomBytes(32).toString("base64");
  const t = await createTestDb();
  db = t.db;
  close = t.close;
  [a] = await seedAgencies(db, 1);
  f = membersOf(a);
});

afterEach(async () => {
  await close?.();
  close = undefined;
  process.env.RGE_TOKEN_KEY = savedKey;
});

const owner = <T>(fn: (tx: Parameters<Parameters<typeof asOwner>[1]>[0]) => Promise<T>) => asOwner(db, fn);

let inboxN = 0;
async function seedInbox(userId: string) {
  await owner((tx) =>
    tx.insert(inboxes).values({ agencyId: a.id, userId, email: `box${++inboxN}@example.com`, backfillFrom: new Date("2026-01-01T00:00:00Z") }),
  );
}

async function seedKey() {
  await owner((tx) =>
    tx.insert(integrationConnections).values({ agencyId: a.id, provider: "apollo", secretEnc: encryptToken(KEY), secretHint: KEY.slice(-4), connectedBy: a.ownerId }),
  );
}

async function seedMpc(over: Partial<typeof mpcs.$inferInsert> = {}) {
  return owner(async (tx) => {
    const [m] = await tx
      .insert(mpcs)
      .values({
        agencyId: a.id,
        ownerUserId: a.recruiterId,
        headlineRole: "Litigation Associate",
        location: "Phoenix, AZ",
        yearsExperience: 6,
        specialtyTags: ["Litigation"],
        payTarget: 180000,
        ...over,
      })
      .returning();
    return m.id;
  });
}

async function setSettings(values: Record<string, unknown>) {
  await owner((tx) => tx.insert(agencySettings).values({ agencyId: a.id, values }));
}

const runs = () => owner((tx) => tx.select().from(researchRuns));
const runMpcRows = () => owner((tx) => tx.select().from(researchRunMpcs));
const candidateRows = () => owner((tx) => tx.select().from(researchCandidates));

async function seedRun(over: Partial<typeof researchRuns.$inferInsert> = {}) {
  return owner(async (tx) => {
    const [r] = await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: TODAY, ...over }).returning();
    return r.id;
  });
}

async function seedRunMpc(runId: string, mpcId: string, over: Partial<typeof researchRunMpcs.$inferInsert> = {}) {
  return owner(async (tx) => {
    const [r] = await tx
      .insert(researchRunMpcs)
      .values({ agencyId: a.id, runId, mpcId, ownerUserId: a.recruiterId, target: 10, status: "qualifying", ...over })
      .returning();
    return r.id;
  });
}

const discovered = (domain: string, over: Partial<DiscoveredCompany> = {}): DiscoveredCompany => ({
  name: `Firm ${domain}`,
  domain,
  kind: "speculative",
  postingUrl: null,
  postingTitle: null,
  reportsTo: null,
  decisionMakerTitles: ["Managing Partner"],
  officeCity: "Phoenix, AZ",
  locationMatch: "in_area",
  employerType: "firm",
  isRecruitingFirm: false,
  licenseRegion: null,
  salaryMin: null,
  salaryMax: null,
  yearsMax: null,
  noRecruiters: false,
  scores: { specialty: 3, seniority: 2, location: 2, hiringSignal: 0 },
  whyCompany: "Handles the commercial litigation the candidate has run for six years.",
  sourceUrl: `https://${domain}/about`,
  ...over,
});

async function seedCandidates(runId: string, runMpcId: string, mpcId: string, n: number, over: Partial<typeof researchCandidates.$inferInsert> = {}) {
  return owner(async (tx) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const domain = `firm${i}.example.com`;
      const [c] = await tx
        .insert(researchCandidates)
        .values({ agencyId: a.id, runId, runMpcId, mpcId, companyName: `Firm ${i}`, domain, kind: "speculative", discovered: discovered(domain), ...over })
        .returning();
      ids.push(c.id);
    }
    return ids;
  });
}

type Calls = { apollo: number; ai: number };
function paidSpies(): { calls: Calls; apollo: ApolloApi; generate: ReturnType<typeof fakeGenerate> } {
  const calls: Calls = { apollo: 0, ai: 0 };
  const apollo: ApolloApi = {
    async authHealth() {
      calls.apollo++;
      return true;
    },
    async searchPeople() {
      calls.apollo++;
      return [];
    },
    async matchPerson() {
      calls.apollo++;
      return null;
    },
  };
  const generate = fakeGenerate({ companies: [], shortfallNote: null });
  return { calls, apollo, generate };
}

describe("local time", () => {
  test("localDate and localTime use the agency time zone", () => {
    expect(localDate(MON_0500, "America/Phoenix")).toBe("2026-12-14");
    expect(localTime(MON_0500, "America/Phoenix")).toBe("05:00");
    expect(localTime(new Date("2026-12-14T07:00:00Z"), "America/Phoenix")).toBe("00:00");
    expect(localDate(new Date("2026-12-14T06:59:00Z"), "America/Phoenix")).toBe("2026-12-13");
  });
});

describe("ensureDailyRun", () => {
  test("starts one daily run per local send day at 05:00 local", async () => {
    await seedInbox(a.recruiterId);
    await seedKey();
    await seedMpc();
    expect(await ensureDailyRun(a.id, MON_0459)).toBeNull();
    expect(await runs()).toHaveLength(0);
    const id = await ensureDailyRun(a.id, MON_0500);
    expect(id).toEqual(expect.any(String));
    expect(await ensureDailyRun(a.id, MON_1000)).toBeNull();
    expect(await ensureDailyRun(a.id, FRI_0500)).toBeNull();
    const all = await runs();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ kind: "daily", runDate: TODAY, status: "running", capacityTotal: 40 });
    expect(await runMpcRows()).toEqual([expect.objectContaining({ runId: id, target: 10, status: "pending" })]);
    // After the send window closes, no run starts.
    expect(await ensureDailyRun(a.id, new Date("2026-12-16T00:30:00Z"))).toBeNull();
  });

  test("New York on the November daylight saving date starts at 05:00 standard time", async () => {
    await setSettings({ timeZone: "America/New_York", sendDays: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] });
    await seedInbox(a.recruiterId);
    await seedKey();
    await seedMpc();
    // Sunday 2026-11-01: clocks fell back at 06:00Z, so 09:30Z is 04:30 EST and 10:00Z is 05:00 EST.
    expect(await ensureDailyRun(a.id, new Date("2026-11-01T09:30:00Z"))).toBeNull();
    expect(await ensureDailyRun(a.id, new Date("2026-11-01T10:00:00Z"))).toEqual(expect.any(String));
    expect((await runs())[0]!.runDate).toBe("2026-11-01");
    // The day before (EDT), 05:00 local is 09:00Z.
    expect(await ensureDailyRun(a.id, new Date("2026-10-31T08:59:00Z"))).toBeNull();
    expect(await ensureDailyRun(a.id, new Date("2026-10-31T09:00:00Z"))).toEqual(expect.any(String));
  });

  test("zero capacity creates a done run and calls nothing paid", async () => {
    await seedKey();
    await seedMpc();
    const id = await ensureDailyRun(a.id, MON_0500);
    const [run] = await runs();
    expect(run).toMatchObject({ id, status: "done", stopReason: "No connected inbox, nothing researched", capacityTotal: 0 });
    expect(run!.finishedAt).not.toBeNull();
    expect(await runMpcRows()).toHaveLength(0);
    const spies = paidSpies();
    await runResearchTick(FAR(), { apollo: spies.apollo, generate: spies.generate, now: () => MON_1000 });
    expect(spies.calls.apollo).toBe(0);
    expect(spies.generate.calls).toHaveLength(0);
  });

  test("no Apollo key creates a done run and nothing paid runs", async () => {
    await seedInbox(a.recruiterId);
    await seedMpc();
    await ensureDailyRun(a.id, MON_0500);
    const [run] = await runs();
    expect(run).toMatchObject({ status: "done", stopReason: "No data provider key connected, nothing researched" });
    const spies = paidSpies();
    await runResearchTick(FAR(), { apollo: spies.apollo, generate: spies.generate, now: () => MON_1000 });
    expect(spies.calls.apollo).toBe(0);
    expect(spies.generate.calls).toHaveLength(0);
  });

  test("paused, draft, exhausted MPCs and MPCs of removed members are not researched", async () => {
    await seedInbox(a.recruiterId);
    await seedInbox(a.recruiter2Id);
    await seedKey();
    const active = await seedMpc();
    await seedMpc({ status: "paused" });
    await seedMpc({ status: "draft", headlineRole: null, location: null });
    await seedMpc({ exhaustedAt: new Date("2026-12-01T00:00:00Z") });
    await seedMpc({ ownerUserId: a.recruiter2Id });
    await owner((tx) => tx.update(memberships).set({ status: "removed" }).where(eq(memberships.userId, a.recruiter2Id)));
    await ensureDailyRun(a.id, MON_0500);
    const rows = await runMpcRows();
    expect(rows.map((r) => r.mpcId)).toEqual([active]);
    expect((await runs())[0]!.capacityTotal).toBe(40);
  });

  test("a posting that went away moves an open prospect to needs research with posting_gone", async () => {
    await seedInbox(a.recruiterId);
    await seedKey();
    const mpcId = await seedMpc();
    const domain = "gonefirm.example.com";
    const url = `https://${domain}/careers/123`;
    const liveUrl = `https://${domain}/careers/456`;
    const earlier = await seedRun({ runDate: "2026-12-10" });
    const { gone, kept } = await owner(async (tx) => {
      const [c] = await tx.insert(companies).values({ agencyId: a.id, name: "Gone Firm" }).returning();
      await tx.insert(companyDomains).values({ agencyId: a.id, companyId: c.id, domain });
      const [c2] = await tx.insert(companies).values({ agencyId: a.id, name: "Gone Firm Two" }).returning();
      const [p1] = await tx.insert(postings).values({ agencyId: a.id, companyId: c.id, url, title: "Associate", source: "company_site" }).returning();
      const [p2] = await tx.insert(postings).values({ agencyId: a.id, companyId: c.id, url: liveUrl, title: "Associate", source: "company_site" }).returning();
      const base = { agencyId: a.id, runId: earlier, mpcId, kind: "advertised" as const, bucket: "clean" as const, whyCompany: "Fits the candidate's litigation work." };
      const [gone] = await tx.insert(prospects).values({ ...base, companyId: c.id, postingId: p1.id }).returning();
      const [kept] = await tx.insert(prospects).values({ ...base, companyId: c2.id, postingId: p2.id }).returning();
      return { gone: gone.id, kept: kept.id };
    });
    const fetchImpl = (async (input: RequestInfo | URL) =>
      String(input) === liveUrl ? new Response("<h1>Associate</h1>", { status: 200 }) : new Response("gone", { status: 404 })) as typeof fetch;
    await ensureDailyRun(a.id, MON_0500, { fetchImpl });
    const rows = await owner((tx) => tx.select().from(prospects));
    const goneRow = rows.find((r) => r.id === gone)!;
    const keptRow = rows.find((r) => r.id === kept)!;
    expect(goneRow.bucket).toBe("needs_research");
    expect(goneRow.codes).toContain("posting_gone");
    expect(keptRow.bucket).toBe("clean");
    const [p] = await owner((tx) => tx.select().from(postings).where(eq(postings.url, url)));
    expect(p!.live).toBe(false);
  });
});

describe("runDiscovery", () => {
  test("asks for twice the target, at least 1 and at most 20 companies", async () => {
    expect([0, 1, 3, 10, 11, 50].map(discoveryLimit)).toEqual([1, 2, 6, 20, 20, 20]);
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun();
    const rm = await seedRunMpc(runId, mpcId, { status: "discovering", target: 4 });
    const generate = fakeGenerate({ companies: [], shortfallNote: null });
    await runDiscovery(a.id, rm, { generate, now: () => MON_0500 });
    expect(generate.calls[0]!.prompt).toContain("Find up to 8 companies");
  });

  test("inserts candidates, records usage and drops a company taken by a higher-priority MPC", async () => {
    await seedKey();
    const high = await seedMpc({ overlapPriority: 5 });
    const low = await seedMpc({ overlapPriority: 1 });
    const runId = await seedRun();
    const highRm = await seedRunMpc(runId, high, { status: "discovering" });
    const lowRm = await seedRunMpc(runId, low, { status: "discovering" });
    const now = () => MON_0500;
    // The lower-priority MPC discovers first; its unstarted candidate is taken over by the higher one.
    await runDiscovery(a.id, lowRm, { generate: fakeGenerate({ companies: [discovered("shared.example.com"), discovered("lowonly.example.com")], shortfallNote: null }), now });
    await runDiscovery(a.id, highRm, { generate: fakeGenerate({ companies: [discovered("shared.example.com")], shortfallNote: "Few firms are hiring." }), now });
    const cands = await candidateRows();
    const shared = cands.filter((c) => c.domain === "shared.example.com");
    expect(shared.find((c) => c.mpcId === high)).toMatchObject({ status: "queued" });
    expect(shared.find((c) => c.mpcId === low)).toMatchObject({ status: "done", outcome: "taken_by_higher_priority" });
    expect(cands.find((c) => c.domain === "lowonly.example.com")).toMatchObject({ status: "queued", mpcId: low });
    const rms = await runMpcRows();
    expect(rms.find((r) => r.id === highRm)).toMatchObject({ status: "qualifying", discoveryNote: "Few firms are hiring." });

    // Now the higher-priority MPC holds it: a later lower-priority listing is dropped.
    const low2 = await seedMpc({ overlapPriority: 0 });
    const low2Rm = await seedRunMpc(runId, low2, { status: "discovering" });
    await runDiscovery(a.id, low2Rm, { generate: fakeGenerate({ companies: [discovered("shared.example.com")], shortfallNote: null }), now });
    const again = (await candidateRows()).find((c) => c.mpcId === low2);
    expect(again).toMatchObject({ status: "done", outcome: "taken_by_higher_priority" });
  });

  test("a company already prospected for one MPC does not count as held by it: another MPC still queues it", async () => {
    await seedKey();
    const high = await seedMpc({ overlapPriority: 5 });
    const low = await seedMpc({ overlapPriority: 1 });
    const domain = "shared.example.com";
    // An earlier daily run left an open Clean prospect for the higher-priority MPC.
    await owner(async (tx) => {
      const [c] = await tx.insert(companies).values({ agencyId: a.id, name: "Shared Firm" }).returning();
      await tx.insert(companyDomains).values({ agencyId: a.id, companyId: c.id, domain });
      const [old] = await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: "2026-12-10" }).returning();
      await tx.insert(prospects).values({ agencyId: a.id, runId: old.id, mpcId: high, companyId: c.id, kind: "speculative", bucket: "clean", whyCompany: "x" });
    });
    const runId = await seedRun();
    const highRm = await seedRunMpc(runId, high, { status: "discovering" });
    const lowRm = await seedRunMpc(runId, low, { status: "discovering" });
    const now = () => MON_0500;
    await runDiscovery(a.id, highRm, { generate: fakeGenerate({ companies: [discovered(domain)], shortfallNote: null }), now });
    await runDiscovery(a.id, lowRm, { generate: fakeGenerate({ companies: [discovered(domain)], shortfallNote: null }), now });
    const cands = (await candidateRows()).filter((c) => c.runId === runId && c.domain === domain);
    expect(cands.find((c) => c.mpcId === high)).toMatchObject({ status: "done", outcome: "already_prospected" });
    expect(cands.find((c) => c.mpcId === low)).toMatchObject({ status: "queued", outcome: null });
  });

  test("a run MPC closed while discovery ran stays closed and takes no candidates", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun();
    const rm = await seedRunMpc(runId, mpcId, { status: "discovering" });
    const inner = fakeGenerate({ companies: [discovered("late.example.com")], shortfallNote: null });
    const generate = Object.assign(
      async (...args: Parameters<typeof inner>) => {
        // The run is stopped while the model is still answering.
        await owner((tx) => tx.update(researchRunMpcs).set({ status: "done", shortfallReason: "Ran out of time before the send window closed" }).where(eq(researchRunMpcs.id, rm)));
        return inner(...args);
      },
      { calls: inner.calls },
    ) as typeof inner;
    await runDiscovery(a.id, rm, { generate, now: () => MON_0500 });
    expect((await runMpcRows())[0]).toMatchObject({ status: "done", shortfallReason: "Ran out of time before the send window closed" });
    expect(await candidateRows()).toHaveLength(0);
  });
});

describe("runResearchTick", () => {
  test("AI calls made in a tick are aborted at the tick deadline", async () => {
    let seen: AbortSignal | undefined;
    const inner = (async (args: Parameters<GenerateFn>[0]) => {
      seen = args.abortSignal;
      await new Promise((_resolve, reject) => args.abortSignal?.addEventListener("abort", () => reject(args.abortSignal!.reason)));
      return null;
    }) as GenerateFn;
    const bounded = boundedGenerate(inner, Date.now() + 50);
    await expect(bounded({ schema: {} as never, system: "s", prompt: "p" })).rejects.toThrow();
    expect(seen?.aborted).toBe(true);
  });

  test("a second daily run that discovers the same firm makes zero Apollo matches", async () => {
    await seedKey();
    await seedInbox(a.recruiterId);
    const mpcId = await seedMpc();
    const domain = "repeat.example.com";
    const matches: unknown[] = [];
    const apollo: ApolloApi = {
      async authHealth() {
        return true;
      },
      async searchPeople() {
        return [{ id: "p-repeat", firstName: "Pat", lastNameObfuscated: "Ex***", title: "Managing Partner" }];
      },
      async matchPerson(_key, by) {
        matches.push(by);
        return {
          id: "p-repeat",
          firstName: "Pat",
          lastName: "Example",
          title: "Managing Partner",
          email: `pat@${domain}`,
          emailStatus: "verified",
          catchAll: false,
          orgDomain: domain,
          city: "Phoenix",
          state: "Arizona",
        };
      },
    };
    const discoveryOut = { companies: [discovered(domain)], shortfallNote: null };
    const pick = { personId: "p-repeat", rule: "most_senior", whyPerson: "Leads the Phoenix office." };
    const generate = (async (args: Parameters<GenerateFn>[0]) => (args.tools && "web_search" in args.tools && args.model === "claude-sonnet-5-5" ? discoveryOut : pick)) as GenerateFn;

    await runResearchTick(FAR(), { now: () => MON_1000, apollo, generate, minRemainingMs: NO_MIN });
    expect(matches).toHaveLength(1);
    const first = await owner((tx) => tx.select().from(prospects));
    expect(first).toHaveLength(1);
    expect(["clean", "flagged"]).toContain(first[0]!.bucket);

    // Tuesday: discovery names the same firm. It is not researched again.
    const TUE_1000 = new Date("2026-12-15T17:00:00Z");
    await runResearchTick(FAR(), { now: () => TUE_1000, apollo, generate, minRemainingMs: NO_MIN });
    expect(matches).toHaveLength(1);
    const tueRun = (await runs()).find((r) => r.runDate === "2026-12-15")!;
    const tueCands = (await candidateRows()).filter((c) => c.runId === tueRun.id);
    expect(tueCands).toHaveLength(1);
    expect(tueCands[0]).toMatchObject({ domain, status: "done", outcome: "already_prospected", mpcId });
    expect(await owner((tx) => tx.select().from(prospects).where(eq(prospects.runId, tueRun.id)))).toHaveLength(0);
  });

  test("two concurrent ticks never claim the same candidate", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun();
    const rm = await seedRunMpc(runId, mpcId);
    const ids = await seedCandidates(runId, rm, mpcId, 9);
    const seen: string[] = [];
    const processCandidate = async (agencyId: string, id: string) => {
      seen.push(id);
      await new Promise((r) => setTimeout(r, 15));
      await asOwner(db, (tx) =>
        tx.update(researchCandidates).set({ status: "done", outcome: "clean", leasedUntil: null }).where(and(eq(researchCandidates.id, id), eq(researchCandidates.agencyId, agencyId))),
      );
      return "done" as const;
    };
    const deps = { now: () => MON_1000, processCandidate };
    const [r1, r2] = await Promise.all([runResearchTick(FAR(), deps), runResearchTick(FAR(), deps)]);
    expect([...seen].sort()).toEqual([...ids].sort());
    expect(new Set(seen).size).toBe(seen.length);
    expect(r1.steps + r2.steps).toBe(9);
    expect((await candidateRows()).every((c) => c.status === "done")).toBe(true);
    // Nothing left to do: the run is finished.
    expect((await runs())[0]).toMatchObject({ status: "done" });
  });

  test("a candidate failing three times becomes failed with a sanitized error", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun();
    const rm = await seedRunMpc(runId, mpcId, { found: 1 });
    const [id] = await seedCandidates(runId, rm, mpcId, 1, { state: { reserved: true } });
    const processCandidate = async () => {
      const e = new Error(`Apollo said no for ${KEY}\n    at secret (/srv/app.js:1:1)`);
      throw e;
    };
    const deps = { now: () => MON_1000, processCandidate };
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await runResearchTick(FAR(), deps);
      const [c] = await candidateRows();
      expect(c!.attempts).toBe(i + 1);
      // Retries wait out a short backoff; clear it so the next tick can retry now.
      await owner((tx) => tx.update(researchCandidates).set({ leasedUntil: null }).where(eq(researchCandidates.id, id!)));
    }
    const [c] = await candidateRows();
    expect(c).toMatchObject({ status: "failed", outcome: "failed" });
    expect(c!.lastError).toContain("Apollo said no");
    expect(c!.lastError).not.toContain(KEY);
    expect(c!.lastError).not.toContain("\n");
    expect(c!.lastError).not.toContain("app.js");
    // The reserved slot was given back.
    expect((await runMpcRows())[0]!.found).toBe(0);
  });

  test("after the send window closes, queued work is parked and the run is stopped", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun();
    const rm = await seedRunMpc(runId, mpcId);
    await seedCandidates(runId, rm, mpcId, 3);
    const mpc2 = await seedMpc();
    await seedRunMpc(runId, mpc2, { status: "pending" });
    const processCandidate = vi.fn(async () => "done" as const);
    const spies = paidSpies();
    await runResearchTick(FAR(), { now: () => MON_1800, processCandidate, generate: spies.generate });
    expect(processCandidate).not.toHaveBeenCalled();
    expect(spies.generate.calls).toHaveLength(0);
    expect((await candidateRows()).every((c) => c.status === "parked")).toBe(true);
    const [run] = await runs();
    expect(run).toMatchObject({ status: "stopped", stopReason: "Ran out of time before the send window closed" });
    expect(run!.finishedAt).not.toBeNull();
  });

  test("parked candidates go back to the queue while the run MPC is under target", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun();
    const rm = await seedRunMpc(runId, mpcId, { found: 2, target: 3 });
    await seedCandidates(runId, rm, mpcId, 2, { status: "parked", outcome: "parked" });
    const processCandidate = vi.fn(async (agencyId: string, id: string) => {
      await asOwner(db, (tx) => tx.update(researchCandidates).set({ status: "done", leasedUntil: null }).where(eq(researchCandidates.id, id)));
      return "done" as const;
    });
    await runResearchTick(FAR(), { now: () => MON_1000, processCandidate });
    expect(processCandidate).toHaveBeenCalledTimes(2);
  });

  test("queued candidates of a finished run are never processed", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun({ status: "stopped", stopReason: "Ran out of time before the send window closed" });
    const rm = await seedRunMpc(runId, mpcId);
    await seedCandidates(runId, rm, mpcId, 2);
    const processCandidate = vi.fn(async () => "done" as const);
    await runResearchTick(FAR(), { now: () => MON_1000, processCandidate });
    expect(processCandidate).not.toHaveBeenCalled();
  });

  test("a pending run MPC is discovered and its candidates processed in the same tick", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun();
    await seedRunMpc(runId, mpcId, { status: "pending" });
    const processCandidate = vi.fn(async (agencyId: string, id: string) => {
      await asOwner(db, (tx) => tx.update(researchCandidates).set({ status: "done", leasedUntil: null }).where(eq(researchCandidates.id, id)));
      return "done" as const;
    });
    const generate = fakeGenerate({ companies: [discovered("a.example.com"), discovered("b.example.com")], shortfallNote: null });
    const out = await runResearchTick(FAR(), { now: () => MON_1000, processCandidate, generate });
    expect(generate.calls).toHaveLength(1);
    expect(processCandidate).toHaveBeenCalledTimes(2);
    expect(out.steps).toBe(3);
    expect((await runs())[0]).toMatchObject({ status: "done" });
  });

  test("nothing is claimed without enough time left to finish it", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun();
    const rm = await seedRunMpc(runId, mpcId);
    await seedCandidates(runId, rm, mpcId, 1);
    await seedRunMpc(runId, await seedMpc(), { status: "pending" });
    const processCandidate = vi.fn(async (agencyId: string, id: string) => {
      await asOwner(db, (tx) => tx.update(researchCandidates).set({ status: "done", leasedUntil: null }).where(eq(researchCandidates.id, id)));
      return "done" as const;
    });
    const generate = fakeGenerate({ companies: [], shortfallNote: null });
    // Under a minute left: no candidate, no discovery.
    await runResearchTick(Date.now() + CANDIDATE_MIN_MS - 1_000, { now: () => MON_1000, processCandidate, generate });
    expect(processCandidate).not.toHaveBeenCalled();
    expect(generate.calls).toHaveLength(0);
    expect((await candidateRows())[0]!.attempts).toBe(0);
    // Enough for a candidate but not for a discovery.
    await runResearchTick(Date.now() + DISCOVERY_MIN_MS - 1_000, { now: () => MON_1000, processCandidate, generate });
    expect(processCandidate).toHaveBeenCalledTimes(1);
    expect(generate.calls).toHaveLength(0);
    expect((await runMpcRows()).find((r) => r.status === "pending")).toBeDefined();
  });

  test("one agency's deep queue does not starve another agency", async () => {
    const first = a;
    await seedKey();
    const deepMpc = await seedMpc();
    const deepRun = await seedRun();
    const deepRm = await seedRunMpc(deepRun, deepMpc);
    await seedCandidates(deepRun, deepRm, deepMpc, 200);
    [a] = await seedAgencies(db, 1);
    const second = a;
    await seedKey();
    const smallMpc = await seedMpc();
    const smallRun = await seedRun();
    const smallRm = await seedRunMpc(smallRun, smallMpc);
    const [smallId] = await seedCandidates(smallRun, smallRm, smallMpc, 1);
    a = first;
    const seen: string[] = [];
    const processCandidate = async (agencyId: string, id: string) => {
      seen.push(agencyId);
      await new Promise((r) => setTimeout(r, 20));
      await asOwner(db, (tx) => tx.update(researchCandidates).set({ status: "done", leasedUntil: null }).where(eq(researchCandidates.id, id)));
      return "done" as const;
    };
    // Far less time than the deep queue needs.
    await runResearchTick(Date.now() + 1_500, { now: () => MON_1000, processCandidate, minRemainingMs: NO_MIN });
    const small = await asOwner(db, (tx) => tx.select().from(researchCandidates).where(eq(researchCandidates.id, smallId!)));
    expect(small[0]!.status).toBe("done");
    expect(seen).toContain(second.id);
    expect(seen.filter((x) => x === first.id).length).toBeGreaterThan(0);
    expect(seen.filter((x) => x === first.id).length).toBeLessThan(200);
  });

  test("parking gives back the attempt it was claimed with", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const runId = await seedRun();
    const rm = await seedRunMpc(runId, mpcId, { found: 10, target: 10 });
    await seedCandidates(runId, rm, mpcId, 1);
    const processCandidate = vi.fn(async (agencyId: string, id: string) => {
      await asOwner(db, (tx) => tx.update(researchCandidates).set({ status: "parked", outcome: "parked" }).where(eq(researchCandidates.id, id)));
      return "parked" as const;
    });
    for (let i = 0; i < MAX_ATTEMPTS + 1; i++) {
      await runResearchTick(FAR(), { now: () => MON_1000, processCandidate });
      const [c] = await candidateRows();
      expect(c).toMatchObject({ status: "parked", attempts: 0 });
      // With nothing queued the run finished. Reopen it as if a slot had freed up mid-run.
      await owner(async (tx) => {
        await tx.update(researchRuns).set({ status: "running", finishedAt: null }).where(eq(researchRuns.id, runId));
        await tx.update(researchRunMpcs).set({ status: "qualifying", found: 10, shortfallReason: null }).where(eq(researchRunMpcs.id, rm));
        await tx.update(researchCandidates).set({ status: "queued", outcome: null }).where(eq(researchCandidates.runMpcId, rm));
      });
    }
    expect(processCandidate).toHaveBeenCalledTimes(MAX_ATTEMPTS + 1);
  });

  test("posting re-checks stop at the deadline and carry on where they stopped", async () => {
    await seedKey();
    const mpcId = await seedMpc();
    const earlier = await seedRun({ runDate: "2026-12-10", status: "done" });
    const urls = ["https://one.example.com/careers/1", "https://two.example.com/careers/2"];
    await owner(async (tx) => {
      for (const [i, url] of urls.entries()) {
        const [c] = await tx.insert(companies).values({ agencyId: a.id, name: `Firm ${i}` }).returning();
        await tx.insert(companyDomains).values({ agencyId: a.id, companyId: c.id, domain: new URL(url).hostname });
        const [p] = await tx.insert(postings).values({ agencyId: a.id, companyId: c.id, url, title: "Associate", source: "company_site" }).returning();
        await tx.insert(prospects).values({
          agencyId: a.id, runId: earlier, mpcId, companyId: c.id, postingId: p.id, kind: "advertised", bucket: "clean",
          whyCompany: "Fits the candidate's litigation work.", createdAt: new Date(`2026-12-1${i}T12:00:00Z`),
        });
      }
    });
    const runId = await seedRun();
    const fetched: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      await new Promise((r) => setTimeout(r, 50));
      return new Response("<h1>Associate</h1>", { status: 200 });
    }) as typeof fetch;
    // Time for one check only.
    expect(await recheckPostings(a.id, runId, MON_0500, { fetchImpl, deadline: Date.now() + RECHECK_MIN_MS + 30 })).toBe(1);
    // The most recently used posting goes first.
    expect(fetched.every((u) => u.startsWith(urls[1]!))).toBe(true);
    fetched.length = 0;
    expect(await recheckPostings(a.id, runId, MON_0500, { fetchImpl })).toBe(1);
    expect(fetched.every((u) => u.startsWith(urls[0]!))).toBe(true);
    expect(await recheckPostings(a.id, runId, MON_0500, { fetchImpl })).toBe(0);
  });
});

describe("finishRun", () => {
  async function seedProspects(runId: string, mpcId: string, rows: { bucket: "clean" | "flagged" | "needs_research" | "drop"; codes: string[] }[]) {
    await owner(async (tx) => {
      for (const [i, r] of rows.entries()) {
        const [c] = await tx.insert(companies).values({ agencyId: a.id, name: `Co ${i}` }).returning();
        await tx.insert(prospects).values({ agencyId: a.id, runId, mpcId, companyId: c.id, kind: "speculative", bucket: r.bucket, codes: r.codes, whyCompany: "Fits the candidate." });
      }
    });
  }

  test("finishRun writes the shortfall reason from codes and the discovery note", async () => {
    const mpcId = await seedMpc();
    const runId = await seedRun();
    await seedRunMpc(runId, mpcId, { discoveryNote: "Few firms in the area are hiring." });
    await seedProspects(runId, mpcId, [
      ...Array.from({ length: 3 }, () => ({ bucket: "clean" as const, codes: [] })),
      ...Array.from({ length: 6 }, () => ({ bucket: "drop" as const, codes: ["location"] })),
      ...Array.from({ length: 4 }, () => ({ bucket: "needs_research" as const, codes: ["no_verified_email"] })),
    ]);
    await finishRun(a.id, runId);
    const [rm] = await runMpcRows();
    expect(rm).toMatchObject({
      status: "done",
      found: 3,
      shortfallReason: "Found 3 of 10: 6 outside the area, 4 without a verified email. Few firms in the area are hiring.",
    });
    expect(rm!.shortfallReason).not.toContain("—");
    const [run] = await runs();
    expect(run).toMatchObject({ status: "done" });
    expect(run!.summary).toMatchObject({ target: 10, found: 3, clean: 3, flagged: 0, needsResearch: 4, dropped: 6, apolloMatches: 0 });
    expect((await owner((tx) => tx.select().from(mpcs).where(eq(mpcs.id, mpcId))))[0]!.researchEmptyStreak).toBe(0);
  });

  test("three empty daily runs mark the MPC exhausted, and editing its target cities clears it", async () => {
    const mpcId = await seedMpc();
    for (let i = 0; i < EXHAUSTED_AFTER; i++) {
      // A preview never touches the streak.
      const preview = await seedRun({ kind: "preview", runDate: `2026-12-0${i + 1}`, paidLookups: false });
      await seedRunMpc(preview, mpcId);
      await finishRun(a.id, preview);
      const runId = await seedRun({ runDate: `2026-12-0${i + 1}` });
      await seedRunMpc(runId, mpcId);
      const [before] = await owner((tx) => tx.select().from(mpcs).where(eq(mpcs.id, mpcId)));
      expect(before!.exhaustedAt).toBeNull();
      await finishRun(a.id, runId);
    }
    const [m] = await owner((tx) => tx.select().from(mpcs).where(eq(mpcs.id, mpcId)));
    expect(m!.researchEmptyStreak).toBe(EXHAUSTED_AFTER);
    expect(m!.exhaustedAt).not.toBeNull();

    // Saving the same profile keeps it exhausted; changing the target cities clears it.
    const input = { headlineRole: "Litigation Associate", location: "Phoenix, AZ", yearsExperience: 6, payTarget: 180000, specialtyTags: ["Litigation"] };
    expect(await asMember(f.recA, () => updateMpc(mpcId, input))).toEqual({ ok: true });
    expect((await owner((tx) => tx.select().from(mpcs).where(eq(mpcs.id, mpcId))))[0]!.exhaustedAt).not.toBeNull();
    expect(await asMember(f.recA, () => updateMpc(mpcId, { ...input, targetCities: ["Tucson, AZ"] }))).toEqual({ ok: true });
    const [cleared] = await owner((tx) => tx.select().from(mpcs).where(eq(mpcs.id, mpcId)));
    expect(cleared!.exhaustedAt).toBeNull();
    expect(cleared!.researchEmptyStreak).toBe(0);
  });

  test("a daily run whose companies were never looked up does not count as empty", async () => {
    const mpcId = await seedMpc();
    const runId = await seedRun();
    await seedRunMpc(runId, mpcId);
    await seedProspects(runId, mpcId, [
      { bucket: "needs_research", codes: ["provider_failing"] },
      { bucket: "needs_research", codes: ["budget_reached"] },
    ]);
    await finishRun(a.id, runId);
    expect((await owner((tx) => tx.select().from(mpcs).where(eq(mpcs.id, mpcId))))[0]!.researchEmptyStreak).toBe(0);
  });

  test("finishing twice changes nothing the second time", async () => {
    const mpcId = await seedMpc();
    const runId = await seedRun();
    await seedRunMpc(runId, mpcId);
    await finishRun(a.id, runId);
    await finishRun(a.id, runId);
    expect((await owner((tx) => tx.select().from(mpcs).where(eq(mpcs.id, mpcId))))[0]!.researchEmptyStreak).toBe(1);
  });
});

describe("startPreviewRun", () => {
  test("preview is limited to once per MPC per day and recruiters can preview only their own MPCs", async () => {
    const mpcId = await seedMpc();
    expect(await asMember(f.recB, () => startPreviewRun(mpcId))).toEqual({ ok: false, error: "You can only preview research for your own MPCs." });
    const first = await asMember(f.recA, () => startPreviewRun(mpcId));
    expect(first).toEqual({ ok: true, runId: expect.any(String) });
    const [run] = await runs();
    expect(run).toMatchObject({ kind: "preview", paidLookups: false, startedBy: a.recruiterId, status: "running" });
    expect(await runMpcRows()).toEqual([expect.objectContaining({ mpcId, target: 10, status: "pending", ownerUserId: a.recruiterId })]);
    expect(await asMember(f.recA, () => startPreviewRun(mpcId))).toEqual({ ok: false, error: "This MPC already had a research preview today. Try again tomorrow." });
    // A manager may preview anyone's MPC, within the same limit.
    const other = await seedMpc();
    expect(await asMember(f.admin, () => startPreviewRun(other))).toEqual({ ok: true, runId: expect.any(String) });
  });

  test("an agency gets at most 10 previews a day", async () => {
    const date = localDate(new Date(), "America/Phoenix");
    for (let i = 0; i < 10; i++) await seedRun({ kind: "preview", runDate: date, paidLookups: false, status: "done" });
    const mpcId = await seedMpc();
    expect(await asMember(f.recA, () => startPreviewRun(mpcId))).toEqual({ ok: false, error: "Your agency has used today's 10 research previews. Try again tomorrow." });
  });
});
