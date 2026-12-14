import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  agencySettings,
  aiUsage,
  companies,
  companyDomains,
  contacts,
  doNotContact,
  firmUniverse,
  integrationConnections,
  ledgerEvents,
  mpcConsents,
  mpcRestrictions,
  mpcs,
  prospects,
  providerUsage,
  researchCandidates,
  researchLog,
  researchRunMpcs,
  researchRuns,
  suppressions,
} from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { ApolloError, type ApolloApi, type ApolloMatch, type ApolloPerson } from "@/lib/apollo/client";
import { encryptToken } from "@/lib/google/crypto";
import type { DiscoveredCompany } from "@/lib/research/discover";
import { logStep } from "@/lib/research/log";
import { processCandidate, releaseReservation, type PipelineDeps } from "@/lib/research/pipeline";
import { fakeGenerate } from "../helpers/fake-ai";
import { asOwner, createTestDb, seedAgencies, type SeededAgency, type TestDb } from "../helpers/test-db";

const KEY = "apollo-secret-key-zq81x7";
const NOW = new Date("2026-12-14T15:00:00Z");
const DOMAIN = "examplelegal.example.com";
const savedKey = process.env.RGE_TOKEN_KEY;

let db: TestDb;
let close: (() => Promise<void>) | undefined;
let a: SeededAgency;

beforeEach(async () => {
  process.env.RGE_TOKEN_KEY = randomBytes(32).toString("base64");
  const t = await createTestDb();
  db = t.db;
  close = t.close;
  [a] = await seedAgencies(db, 1);
});

afterEach(async () => {
  await close?.();
  close = undefined;
  process.env.RGE_TOKEN_KEY = savedKey;
});

const person = (id: string, title: string): ApolloPerson => ({ id, firstName: "Pat", lastNameObfuscated: "Ex***", title });

const match = (over: Partial<ApolloMatch> = {}): ApolloMatch => ({
  id: "p1",
  firstName: "Pat",
  lastName: "Example",
  title: "Managing Partner",
  email: `pat@${DOMAIN}`,
  emailStatus: "verified",
  catchAll: false,
  orgDomain: DOMAIN,
  city: "Phoenix",
  state: "Arizona",
  ...over,
});

type FakeApollo = ApolloApi & { searches: unknown[]; matches: unknown[]; keys: string[] };

function fakeApollo(opts: { people?: ApolloPerson[]; match?: ApolloMatch | null; searchThrows?: Error; matchThrows?: Error; afterMatch?: () => Promise<void> } = {}): FakeApollo {
  const searches: unknown[] = [];
  const matches: unknown[] = [];
  const keys: string[] = [];
  return {
    searches,
    matches,
    keys,
    async authHealth() {
      return true;
    },
    async searchPeople(k, q) {
      keys.push(k);
      searches.push(q);
      if (opts.searchThrows) throw opts.searchThrows;
      return opts.people ?? [person("p1", "Managing Partner")];
    },
    async matchPerson(k, by) {
      keys.push(k);
      matches.push(by);
      if (opts.matchThrows) throw opts.matchThrows;
      await opts.afterMatch?.();
      return opts.match === undefined ? match() : opts.match;
    },
  };
}

const calls = (f: FakeApollo) => f.searches.length + f.matches.length;

function okFetch(routes: Record<string, () => Response> = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const route = routes[String(input)];
    return route ? route() : new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function deps(apollo: FakeApollo, over: Partial<PipelineDeps> = {}): PipelineDeps {
  return {
    apollo,
    generate: fakeGenerate({ personId: "p1", rule: "most_senior", whyPerson: "Leads the Phoenix office." }),
    fetchImpl: okFetch(),
    now: () => NOW,
    ...over,
  };
}

const discovered = (over: Partial<DiscoveredCompany> = {}): DiscoveredCompany => ({
  name: "Example Legal LLP",
  domain: DOMAIN,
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
  sourceUrl: `https://${DOMAIN}/about`,
  ...over,
});

type Setup = {
  mpc?: Partial<typeof mpcs.$inferInsert>;
  run?: Partial<typeof researchRuns.$inferInsert>;
  runMpc?: Partial<typeof researchRunMpcs.$inferInsert>;
  apolloKey?: boolean;
  consent?: boolean;
};

async function setup(opts: Setup = {}) {
  return asOwner(db, async (tx) => {
    const [mpc] = await tx
      .insert(mpcs)
      .values({
        agencyId: a.id,
        ownerUserId: a.recruiterId,
        headlineRole: "Litigation Associate",
        location: "Phoenix, AZ",
        yearsExperience: 6,
        specialtyTags: ["Litigation"],
        payFloor: 150000,
        payTarget: 180000,
        ...opts.mpc,
      })
      .returning();
    if (opts.consent !== false) {
      await tx.insert(mpcConsents).values({ agencyId: a.id, mpcId: mpc.id, givenOn: "2026-12-01", method: "email", recordedBy: a.recruiterId });
    }
    if (opts.apolloKey !== false) {
      await tx.insert(integrationConnections).values({
        agencyId: a.id,
        provider: "apollo",
        secretEnc: encryptToken(KEY),
        secretHint: KEY.slice(-4),
        connectedBy: a.ownerId,
      });
    }
    const [run] = await tx
      .insert(researchRuns)
      .values({ agencyId: a.id, kind: "daily", runDate: "2026-12-14", ...opts.run })
      .returning();
    const [runMpc] = await tx
      .insert(researchRunMpcs)
      .values({ agencyId: a.id, runId: run.id, mpcId: mpc.id, ownerUserId: a.recruiterId, target: 10, status: "qualifying", ...opts.runMpc })
      .returning();
    return { mpcId: mpc.id, runId: run.id, runMpcId: runMpc.id };
  });
}

type Ctx = Awaited<ReturnType<typeof setup>>;

async function addCandidate(ctx: Ctx, d: DiscoveredCompany): Promise<string> {
  return asOwner(db, async (tx) => {
    const [row] = await tx
      .insert(researchCandidates)
      .values({
        agencyId: a.id,
        runId: ctx.runId,
        runMpcId: ctx.runMpcId,
        mpcId: ctx.mpcId,
        companyName: d.name,
        domain: d.domain,
        kind: d.kind,
        discovered: d,
        leasedUntil: new Date(NOW.getTime() + 60_000),
      })
      .returning();
    return row.id;
  });
}

const owner = <T>(fn: (tx: Parameters<Parameters<typeof asOwner>[1]>[0]) => Promise<T>) => asOwner(db, fn);

async function prospectFor(candidateId: string) {
  return owner(async (tx) => {
    const [c] = await tx.select().from(researchCandidates).where(eq(researchCandidates.id, candidateId));
    const [p] = await tx
      .select()
      .from(prospects)
      .where(and(eq(prospects.runId, c.runId), eq(prospects.mpcId, c.mpcId), eq(prospects.companyId, c.companyId!)));
    return { candidate: c, prospect: p };
  });
}

async function seedCompany(name: string, domain: string, over: Partial<typeof companies.$inferInsert> = {}) {
  return owner(async (tx) => {
    const [c] = await tx.insert(companies).values({ agencyId: a.id, name, ...over }).returning();
    await tx.insert(companyDomains).values({ agencyId: a.id, companyId: c.id, domain });
    return c.id;
  });
}

describe("logStep", () => {
  test("redacts the Apollo key and x-api-key fields and truncates long values", async () => {
    const ctx = await setup();
    await withAgency(a.id, (tx) =>
      logStep(tx, {
        agencyId: a.id,
        runId: ctx.runId,
        mpcId: ctx.mpcId,
        step: "apollo_search",
        input: { key: KEY, headers: { "x-api-key": "anything", "X-Api-Key": "other" }, note: `sent ${KEY} here` },
        output: { long: "x".repeat(40_000) },
        error: `failed with ${KEY}`,
      }),
    );
    const [row] = await owner((tx) => tx.select().from(researchLog));
    const all = JSON.stringify(row);
    expect(all).not.toContain(KEY);
    expect(all).not.toContain("anything");
    expect(all).toContain("[redacted]");
    expect(JSON.stringify(row.output).length).toBeLessThanOrEqual(16_200);
  });
});

describe("processCandidate", () => {
  test("drops a company matching a confidential restriction or excluded company by name or domain", async () => {
    const ctx = await setup();
    await owner((tx) =>
      tx.insert(mpcRestrictions).values([
        { agencyId: a.id, mpcId: ctx.mpcId, kind: "confidential", value: "example legal" },
        { agencyId: a.id, mpcId: ctx.mpcId, kind: "excluded_company", value: "otherfirm.example.org" },
      ]),
    );
    const apollo = fakeApollo();
    const byName = await addCandidate(ctx, discovered());
    const byDomain = await addCandidate(ctx, discovered({ name: "Totally Different Name", domain: "otherfirm.example.org" }));

    expect(await processCandidate(a.id, byName, deps(apollo))).toBe("done");
    expect(await processCandidate(a.id, byDomain, deps(apollo))).toBe("done");

    const one = await prospectFor(byName);
    expect(one.prospect.bucket).toBe("drop");
    expect(one.prospect.codes).toContain("confidential_employer");
    const two = await prospectFor(byDomain);
    expect(two.prospect.bucket).toBe("drop");
    expect(two.prospect.codes).toContain("mpc_excluded_company");
    expect(calls(apollo)).toBe(0);
  });

  const drops: { name: string; code: string; mpc?: Setup["mpc"]; d?: Partial<DiscoveredCompany>; seed?: (ctx: Ctx) => Promise<unknown> }[] = [
    {
      name: "do-not-contact",
      code: "do_not_contact",
      seed: () => owner((tx) => tx.insert(doNotContact).values({ agencyId: a.id, name: "Example Legal", source: "manual" })),
    },
    { name: "recruiting firm", code: "recruiting_firm", d: { isRecruitingFirm: true } },
    { name: "existing client", code: "existing_client", seed: () => seedCompany("Example Legal LLP", DOMAIN, { isClient: true }) },
    { name: "location", code: "location", d: { locationMatch: "outside" } },
    {
      name: "rejected before in a segment (speculative)",
      code: "rejected_before",
      seed: async () => {
        const companyId = await seedCompany("Example Legal LLP", DOMAIN);
        await owner((tx) => tx.insert(firmUniverse).values({ agencyId: a.id, segment: "litigation|phoenix az", companyId, status: "rejected", reason: "location" }));
      },
    },
    {
      name: "license region",
      code: "license_region",
      d: { licenseRegion: "California" },
      seed: (ctx) => owner((tx) => tx.insert(mpcRestrictions).values({ agencyId: a.id, mpcId: ctx.mpcId, kind: "region_exclusion", value: "California" })),
    },
    { name: "employer type", code: "employer_type", mpc: { employerType: "inhouse" } },
    { name: "overqualified", code: "overqualified", d: { yearsMax: 0 } },
    { name: "strict pay", code: "pay_below_floor", mpc: { payFloorStrict: true }, d: { salaryMax: 100000 } },
  ];

  test.each(drops)("any company-level or hard-filter drop makes zero Apollo calls: $name", async ({ code, mpc, d, seed }) => {
    const ctx = await setup({ mpc });
    await seed?.(ctx);
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered(d));
    expect(await processCandidate(a.id, id, deps(apollo))).toBe("done");
    const { prospect, candidate } = await prospectFor(id);
    expect(prospect.bucket).toBe("drop");
    expect(prospect.codes).toContain(code);
    expect(candidate.status).toBe("done");
    expect(calls(apollo)).toBe(0);
  });

  test("a clean prospect needs T1, an in-area company and nothing in the ledger", async () => {
    const ctx = await setup();
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    expect(await processCandidate(a.id, id, deps(apollo))).toBe("done");

    const { prospect, candidate } = await prospectFor(id);
    expect(prospect.bucket).toBe("clean");
    expect(prospect.emailTier).toBe("T1");
    expect(prospect.codes).toEqual([]);
    expect(prospect.kind).toBe("speculative");
    expect(prospect.postingId).toBeNull();
    expect(prospect.whyCompany).toMatch(/litigation/);
    expect(prospect.whyPerson).toBe("Leads the Phoenix office.");
    const s = prospect.score as Record<string, number>;
    const parts = s.specialty + s.seniority + s.location + s.pay + s.hiringSignal + s.decisionMaker + s.emailTier;
    expect(s.total).toBe(parts);
    expect(prospect.scoreTotal).toBe(parts);
    expect(candidate.status).toBe("done");
    expect(candidate.outcome).toBe("clean");

    await owner(async (tx) => {
      const [rm] = await tx.select().from(researchRunMpcs).where(eq(researchRunMpcs.id, ctx.runMpcId));
      expect(rm.found).toBe(1);
      const universe = await tx.select().from(firmUniverse).where(eq(firmUniverse.companyId, prospect.companyId));
      expect(universe.map((u) => [u.segment, u.status])).toEqual([["litigation|phoenix az", "considered"]]);
      const events = await tx.select().from(ledgerEvents).where(eq(ledgerEvents.dedupeKey, `proposed:${prospect.id}`));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "proposed", source: "rge", email: `pat@${DOMAIN}`, mpcId: ctx.mpcId });
      const [contact] = await tx.select().from(contacts).where(eq(contacts.email, `pat@${DOMAIN}`));
      expect(contact.apolloPersonId).toBe("p1");
      expect(prospect.contactId).toBe(contact.id);
      const [company] = await tx.select().from(companies).where(eq(companies.id, prospect.companyId));
      expect((company.profile as { whyCompany: string }).whyCompany).toMatch(/litigation/);
      const usage = await tx.select().from(providerUsage);
      expect(usage.map((u) => u.operation).sort()).toEqual(["match", "search"]);
      expect(usage.every((u) => u.userId === a.recruiterId && u.runId === ctx.runId)).toBe(true);
      const ai = await tx.select().from(aiUsage);
      expect(ai).toHaveLength(1);
      expect(ai[0]).toMatchObject({ userId: a.recruiterId, purpose: "research_contact" });
      const steps = (await tx.select({ step: researchLog.step }).from(researchLog).where(eq(researchLog.candidateId, id))).map((r) => r.step);
      for (const s of ["company_checks", "hard_filters", "apollo_search", "ai_pick", "apollo_match", "contact_checks", "result"]) {
        expect(steps).toContain(s);
      }
    });
    expect(apollo.matches).toEqual([{ id: "p1" }]);
    expect(apollo.keys.every((k) => k === KEY)).toBe(true);
  });

  test("another contact at a large-firm-list company within the window is clean with an info note", async () => {
    const ctx = await setup();
    await owner((tx) => tx.insert(agencySettings).values({ agencyId: a.id, values: { largeFirmList: ["Example Legal"] } }));
    const companyId = await seedCompany("Example Legal LLP", DOMAIN);
    await owner((tx) =>
      tx.insert(ledgerEvents).values({
        agencyId: a.id,
        type: "sent",
        email: `other@${DOMAIN}`,
        domain: DOMAIN,
        companyId,
        occurredAt: new Date("2026-12-01T15:00:00Z"),
        source: "gmail",
        dedupeKey: "sent:other",
      }),
    );
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(fakeApollo()));
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("clean");
    expect(prospect.infos).toContain("large_firm_other_contact");
  });

  test("another contact at a normal company within the window is flagged", async () => {
    const ctx = await setup();
    const companyId = await seedCompany("Example Legal LLP", DOMAIN);
    await owner((tx) =>
      tx.insert(ledgerEvents).values({
        agencyId: a.id,
        type: "sent",
        email: `other@${DOMAIN}`,
        domain: DOMAIN,
        companyId,
        occurredAt: new Date("2026-12-01T15:00:00Z"),
        source: "gmail",
        dedupeKey: "sent:other",
      }),
    );
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(fakeApollo()));
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("flagged");
    expect(prospect.codes).toContain("company_contact_recent");
  });

  test("a suppressed email is dropped after lookup and never becomes a contact event", async () => {
    const ctx = await setup();
    await owner((tx) => tx.insert(suppressions).values({ agencyId: a.id, email: `pat@${DOMAIN}`, reason: "opted_out", source: "gmail" }));
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo));
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("drop");
    expect(prospect.codes).toContain("suppressed");
    expect(apollo.matches).toHaveLength(1);
    await owner(async (tx) => {
      expect(await tx.select().from(ledgerEvents).where(eq(ledgerEvents.email, `pat@${DOMAIN}`))).toHaveLength(0);
      expect(await tx.select().from(contacts).where(eq(contacts.email, `pat@${DOMAIN}`))).toHaveLength(0);
      const [rm] = await tx.select().from(researchRunMpcs).where(eq(researchRunMpcs.id, ctx.runMpcId));
      expect(rm.found).toBe(0);
    });
  });

  test("the target check parks candidates before any paid step once found reaches target", async () => {
    const ctx = await setup({ runMpc: { target: 2, found: 2 } });
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    expect(await processCandidate(a.id, id, deps(apollo))).toBe("parked");
    const { candidate } = await prospectFor(id);
    expect(candidate.status).toBe("parked");
    expect(candidate.leasedUntil).toBeNull();
    expect(calls(apollo)).toBe(0);
    expect(await owner((tx) => tx.select().from(prospects))).toHaveLength(0);
  });

  test("an unauthorized Apollo response marks the key failing and stops further Apollo calls in the run", async () => {
    const ctx = await setup();
    const apollo = fakeApollo({ searchThrows: new ApolloError("Apollo people search failed: HTTP 401", "unauthorized", 401) });
    const first = await addCandidate(ctx, discovered());
    const second = await addCandidate(ctx, discovered({ name: "Second Example", domain: "second.example.net" }));

    expect(await processCandidate(a.id, first, deps(apollo))).toBe("done");
    const before = calls(apollo);
    expect(before).toBe(1);
    expect(await processCandidate(a.id, second, deps(apollo))).toBe("done");
    expect(calls(apollo)).toBe(before);

    for (const id of [first, second]) {
      const { prospect } = await prospectFor(id);
      expect(prospect.bucket).toBe("needs_research");
      expect(prospect.codes).toContain("provider_failing");
    }
    const [conn] = await owner((tx) => tx.select().from(integrationConnections));
    expect(conn.status).toBe("failing");
  });

  test("Apollo credits used up mark the key failing with a plain reason and send the rest to Needs research, with no retry", async () => {
    const ctx = await setup();
    const apollo = fakeApollo({ matchThrows: new ApolloError("Apollo people match failed: HTTP 402", "credits_exhausted", 402) });
    const first = await addCandidate(ctx, discovered());
    const second = await addCandidate(ctx, discovered({ name: "Second Example", domain: "second.example.net" }));

    // Handled, not rethrown: the tick does not retry it.
    expect(await processCandidate(a.id, first, deps(apollo))).toBe("done");
    const before = calls(apollo);
    expect(await processCandidate(a.id, second, deps(apollo))).toBe("done");
    expect(calls(apollo)).toBe(before);
    for (const id of [first, second]) {
      const { prospect, candidate } = await prospectFor(id);
      expect(candidate.status).toBe("done");
      expect(prospect.bucket).toBe("needs_research");
      expect(prospect.codes).toContain("provider_failing");
    }
    const [conn] = await owner((tx) => tx.select().from(integrationConnections));
    expect(conn).toMatchObject({ status: "failing", lastError: "Apollo credits are used up" });
  });

  test("a person this agency already matched reuses the stored work email with no paid match", async () => {
    const ctx = await setup();
    const companyId = await seedCompany("Example Legal LLP", DOMAIN);
    await owner(async (tx) => {
      const [c] = await tx
        .insert(contacts)
        .values({ agencyId: a.id, email: `pat@${DOMAIN}`, companyId, name: "Pat Example", apolloPersonId: "p1" })
        .returning();
      // An earlier run (another MPC) recorded the tier the paid match gave.
      const [other] = await tx.insert(mpcs).values({ agencyId: a.id, ownerUserId: a.recruiterId, headlineRole: "Tax Manager", location: "Phoenix, AZ", yearsExperience: 8, specialtyTags: ["Tax"] })
        .returning();
      const [old] = await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: "2026-12-10" }).returning();
      await tx.insert(prospects).values({
        agencyId: a.id,
        runId: old.id,
        mpcId: other.id,
        companyId,
        contactId: c.id,
        kind: "speculative",
        bucket: "clean",
        emailTier: "T1",
        whyCompany: "x",
      });
    });
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    expect(await processCandidate(a.id, id, deps(apollo))).toBe("done");
    expect(apollo.matches).toHaveLength(0);
    const { prospect } = await prospectFor(id);
    expect(prospect).toMatchObject({ bucket: "clean", emailTier: "T1" });
    expect(prospect.contactId).not.toBeNull();
    const usage = await owner((tx) => tx.select().from(providerUsage).where(eq(providerUsage.operation, "match")));
    expect(usage).toHaveLength(0);
    const logs = await owner((tx) => tx.select().from(researchLog).where(and(eq(researchLog.candidateId, id), eq(researchLog.step, "apollo_match"))));
    expect(logs).toHaveLength(1);
    expect(logs[0]!.output).toMatchObject({ reused: true, tier: "T1", tierFrom: "prospect" });
  });

  test("a stored email with no recorded tier is reused as T6, and an email off the company domain is not reused", async () => {
    const ctx = await setup();
    const companyId = await seedCompany("Example Legal LLP", DOMAIN);
    await owner((tx) => tx.insert(contacts).values({ agencyId: a.id, email: `pat@${DOMAIN}`, companyId, apolloPersonId: "p1" }));
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo));
    expect(apollo.matches).toHaveLength(0);
    const { prospect } = await prospectFor(id);
    expect(prospect).toMatchObject({ bucket: "needs_research", emailTier: "T6" });
    expect(prospect.codes).toContain("no_verified_email");

    // The same person id stored with an address on another domain is a different job: matched again.
    const ctx2 = await setup({ run: { runDate: "2026-12-15" }, apolloKey: false });
    await owner((tx) => tx.update(contacts).set({ email: "pat@elsewhere.example.org" }));
    const id2 = await addCandidate(ctx2, discovered());
    await processCandidate(a.id, id2, deps(apollo));
    expect(apollo.matches).toHaveLength(1);
  });

  test("rate limits rethrow so the tick can retry", async () => {
    const ctx = await setup();
    const apollo = fakeApollo({ matchThrows: new ApolloError("Apollo people match failed: HTTP 429", "rate_limited", 429) });
    const id = await addCandidate(ctx, discovered());
    await expect(processCandidate(a.id, id, deps(apollo))).rejects.toThrow(/429/);
    const { candidate } = await prospectFor(id);
    expect(candidate.status).toBe("queued");
  });

  test("a resumed candidate does not repeat a saved Apollo match", async () => {
    const ctx = await setup();
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    // Simulates a crash after the match is saved: inserting the prospect fails once.
    await owner(async (tx) => {
      await tx.execute(sql`create function crash_prospect() returns trigger language plpgsql as $$ begin raise exception 'simulated crash'; end $$`);
      await tx.execute(sql`create trigger crash_prospect before insert on prospects for each row execute function crash_prospect()`);
    });
    await expect(processCandidate(a.id, id, deps(apollo))).rejects.toThrow();
    expect(apollo.matches).toHaveLength(1);
    await owner((tx) => tx.execute(sql`drop trigger crash_prospect on prospects`));

    expect(await processCandidate(a.id, id, deps(apollo))).toBe("done");
    expect(apollo.matches).toHaveLength(1);
    expect(apollo.searches).toHaveLength(1);
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("clean");
    const usage = await owner((tx) => tx.select().from(providerUsage).where(eq(providerUsage.operation, "match")));
    expect(usage).toHaveLength(1);
  });

  test("the Apollo key never appears in research_log", async () => {
    const ctx = await setup();
    // The fake echoes the key back in a title, as a misbehaving upstream might.
    const apollo = fakeApollo({ people: [person("p1", `Managing Partner ${KEY}`)] });
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo));
    const rows = await owner((tx) => tx.select().from(researchLog));
    expect(rows.length).toBeGreaterThan(3);
    expect(JSON.stringify(rows)).not.toContain(KEY);
  });

  test("preview runs never call matchPerson and land in needs research with preview_no_lookup", async () => {
    const ctx = await setup({ run: { kind: "preview", paidLookups: false, startedBy: a.recruiterId } });
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo));
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("needs_research");
    expect(prospect.codes).toContain("preview_no_lookup");
    expect(apollo.searches.length).toBeGreaterThan(0);
    expect(apollo.matches).toHaveLength(0);
  });

  test("a stale or unconfirmed posting goes to needs research", async () => {
    const ctx = await setup();
    const apollo = fakeApollo();
    const gh = "https://boards.greenhouse.io/examplelegal/jobs/5001";
    const fetchImpl = okFetch({
      "https://boards-api.greenhouse.io/v1/boards/examplelegal/jobs/5001": () =>
        new Response(
          JSON.stringify({ id: 5001, title: "Litigation Associate", absolute_url: gh, first_published: "2026-01-05T15:00:00Z", updated_at: "2026-02-01T15:00:00Z" }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      "https://busy.example.com/careers/broken": () => new Response("busy", { status: 503 }),
    });
    const adv = { kind: "advertised" as const, postingTitle: "Litigation Associate", scores: { specialty: 3, seniority: 2, location: 2, hiringSignal: 2 } };
    const stale = await addCandidate(ctx, discovered({ ...adv, postingUrl: gh }));
    const gone = await addCandidate(ctx, discovered({ ...adv, name: "Gone Example", domain: "gone.example.net", postingUrl: "https://gone.example.net/jobs/1" }));
    const failed = await addCandidate(ctx, discovered({ ...adv, name: "Busy Example", domain: "busy.example.com", postingUrl: "https://busy.example.com/careers/broken" }));

    for (const id of [stale, gone, failed]) await processCandidate(a.id, id, deps(apollo, { fetchImpl }));

    expect((await prospectFor(stale)).prospect).toMatchObject({ bucket: "needs_research", kind: "advertised" });
    expect((await prospectFor(stale)).prospect.codes).toContain("posting_stale");
    expect((await prospectFor(gone)).prospect.codes).toContain("posting_unconfirmed");
    expect((await prospectFor(gone)).prospect.bucket).toBe("needs_research");
    expect((await prospectFor(failed)).prospect.codes).toContain("posting_unconfirmed");
    expect(calls(apollo)).toBe(0);
  });

  test("a confirmed live posting is stored as advertised with its posting", async () => {
    const ctx = await setup();
    const url = `https://${DOMAIN}/careers/litigation-associate`;
    const fetchImpl = okFetch({ [url]: () => new Response("<html><h1>Litigation\n  Associate</h1></html>", { status: 200 }) });
    const id = await addCandidate(
      ctx,
      discovered({ kind: "advertised", postingUrl: url, postingTitle: "Litigation Associate", scores: { specialty: 3, seniority: 2, location: 2, hiringSignal: 2 } }),
    );
    await processCandidate(a.id, id, deps(fakeApollo(), { fetchImpl }));
    const { prospect } = await prospectFor(id);
    expect(prospect).toMatchObject({ bucket: "clean", kind: "advertised" });
    expect(prospect.postingId).not.toBeNull();
    expect((prospect.score as { hiringSignal: number }).hiringSignal).toBe(2);
  });

  test("month-to-date cost at the ceiling skips AI and Apollo steps with budget_reached", async () => {
    const ctx = await setup();
    await owner((tx) =>
      tx.insert(aiUsage).values({ agencyId: a.id, userId: a.recruiterId, purpose: "research_discovery", model: "claude-sonnet-5-5", inputTokens: 50_000_000, createdAt: new Date("2026-12-10T15:00:00Z") }),
    );
    const apollo = fakeApollo();
    const gen = fakeGenerate({ personId: "p1", rule: "most_senior", whyPerson: "x" });
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo, { generate: gen }));
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("needs_research");
    expect(prospect.codes).toContain("budget_reached");
    expect(calls(apollo)).toBe(0);
    expect(gen.calls).toHaveLength(0);
  });

  test("a prior pitch for this MPC with no new posting or decision maker is dropped before the paid lookup", async () => {
    const ctx = await setup();
    const companyId = await seedCompany("Example Legal LLP", DOMAIN);
    await owner(async (tx) => {
      const [c] = await tx.insert(contacts).values({ agencyId: a.id, email: `pat@${DOMAIN}`, companyId, apolloPersonId: "p1" }).returning();
      await tx.insert(ledgerEvents).values({
        agencyId: a.id,
        type: "sent",
        email: `pat@${DOMAIN}`,
        domain: DOMAIN,
        companyId,
        contactId: c.id,
        mpcId: ctx.mpcId,
        occurredAt: new Date("2026-06-01T15:00:00Z"),
        source: "rge",
        dedupeKey: "sent:prior",
      });
    });
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo));
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("drop");
    expect(prospect.codes).toContain("already_pitched_for_mpc");
    expect(apollo.matches).toHaveLength(0);
  });

  test("missing consent or an open question on the MPC flags the prospect", async () => {
    const ctx = await setup({ consent: false, mpc: { payTarget: null } });
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(fakeApollo()));
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("flagged");
    expect(prospect.codes).toEqual(expect.arrayContaining(["no_consent", "mpc_open_question"]));
  });

  test("a processed candidate is not processed again", async () => {
    const ctx = await setup();
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo));
    const n = calls(apollo);
    expect(await processCandidate(a.id, id, deps(apollo))).toBe("done");
    expect(calls(apollo)).toBe(n);
  });

  async function priorSend(ctx: Ctx, opts: { personId: string | null; mpc?: boolean; at?: Date }) {
    const companyId = await seedCompany("Example Legal LLP", DOMAIN);
    await owner(async (tx) => {
      const [c] = await tx.insert(contacts).values({ agencyId: a.id, email: `pat@${DOMAIN}`, companyId, apolloPersonId: opts.personId }).returning();
      await tx.insert(ledgerEvents).values({
        agencyId: a.id,
        type: "sent",
        email: `pat@${DOMAIN}`,
        domain: DOMAIN,
        companyId,
        contactId: c.id,
        mpcId: opts.mpc === false ? null : ctx.mpcId,
        occurredAt: opts.at ?? new Date("2026-06-01T15:00:00Z"),
        source: "gmail",
        dedupeKey: `sent:prior:${opts.personId}`,
      });
    });
  }

  test("a prior pitch imported without a person id is dropped once the match shows the same email", async () => {
    const ctx = await setup();
    await priorSend(ctx, { personId: null });
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo));
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("drop");
    expect(prospect.codes).toContain("already_pitched_for_mpc");
    expect(apollo.matches).toHaveLength(1);
    const [rm] = await owner((tx) => tx.select().from(researchRunMpcs).where(eq(researchRunMpcs.id, ctx.runMpcId)));
    expect(rm.found).toBe(0);
  });

  test("a web decision maker with no email after a prior pitch goes to needs research without a paid match", async () => {
    const ctx = await setup();
    await priorSend(ctx, { personId: "p9" });
    const apollo = fakeApollo({ people: [] });
    const web = fakeGenerate({
      found: true,
      name: "Pat Example",
      title: "Managing Partner",
      url: `https://${DOMAIN}/team`,
      quote: "Pat Example leads the Phoenix litigation group.",
      rule: "most_senior",
      whyPerson: "Leads the Phoenix office.",
    });
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo, { generate: web }));
    const { prospect } = await prospectFor(id);
    expect(prospect.bucket).toBe("needs_research");
    expect(prospect.codes).toContain("no_verified_email");
    expect(apollo.matches).toHaveLength(0);
  });

  test("an agency-mail address is T5, and a failing agency-mail read after the match repeats no match", async () => {
    const ctx = await setup();
    await priorSend(ctx, { personId: null, mpc: false, at: new Date("2026-01-05T15:00:00Z") });
    // The agency-mail (T5) read fails once, right after the paid match returns.
    let broken = false;
    const apollo = fakeApollo({
      match: match({ emailStatus: "unavailable" }),
      afterMatch: async () => {
        if (broken) return;
        broken = true;
        await owner((tx) => tx.execute(sql`revoke select on ledger_events from rge_app`));
      },
    });
    const id = await addCandidate(ctx, discovered());
    await expect(processCandidate(a.id, id, deps(apollo))).rejects.toThrow();
    await owner((tx) => tx.execute(sql`grant select on ledger_events to rge_app`));
    await processCandidate(a.id, id, deps(apollo));
    expect(apollo.matches).toHaveLength(1);
    const { prospect } = await prospectFor(id);
    expect(prospect.emailTier).toBe("T5");
    expect(prospect.bucket).toBe("flagged");
    expect(prospect.codes).toContain("weak_email_tier");
  });

  test("a failed audit write after the match does not lose the match checkpoint", async () => {
    const ctx = await setup();
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered());
    await owner(async (tx) => {
      await tx.execute(
        sql`create function crash_log() returns trigger language plpgsql as $$ begin if new.step = 'apollo_match' then raise exception 'log down'; end if; return new; end $$`,
      );
      await tx.execute(sql`create trigger crash_log before insert on research_log for each row execute function crash_log()`);
    });
    await expect(processCandidate(a.id, id, deps(apollo))).rejects.toThrow();
    await owner((tx) => tx.execute(sql`drop trigger crash_log on research_log`));
    expect(await processCandidate(a.id, id, deps(apollo))).toBe("done");
    expect(apollo.matches).toHaveLength(1);
    expect(apollo.searches).toHaveLength(1);
  });

  test("two concurrent candidates with one slot left make exactly one paid match", async () => {
    const ctx = await setup({ runMpc: { target: 1 } });
    const apollo = fakeApollo();
    const one = await addCandidate(ctx, discovered());
    const two = await addCandidate(ctx, discovered({ name: "Second Example", domain: "second.example.net" }));
    const results = await Promise.all([processCandidate(a.id, one, deps(apollo)), processCandidate(a.id, two, deps(apollo))]);
    expect(results.sort()).toEqual(["done", "parked"]);
    expect(apollo.matches).toHaveLength(1);
    const [rm] = await owner((tx) => tx.select().from(researchRunMpcs).where(eq(researchRunMpcs.id, ctx.runMpcId)));
    expect(rm.found).toBe(1);
  });

  test("a candidate that ends without a sendable prospect gives its slot back", async () => {
    const ctx = await setup({ runMpc: { target: 1 } });
    const apollo = fakeApollo({ people: [] });
    const id = await addCandidate(ctx, discovered());
    await processCandidate(a.id, id, deps(apollo, { generate: fakeGenerate({ found: false }) }));
    const { prospect } = await prospectFor(id);
    expect(prospect.codes).toContain("no_decision_maker");
    const [rm] = await owner((tx) => tx.select().from(researchRunMpcs).where(eq(researchRunMpcs.id, ctx.runMpcId)));
    expect(rm.found).toBe(0);
  });

  test("a candidate without whyCompany fails loudly and is logged", async () => {
    const ctx = await setup();
    const apollo = fakeApollo();
    const id = await addCandidate(ctx, discovered({ whyCompany: "  " }));
    await expect(processCandidate(a.id, id, deps(apollo))).rejects.toThrow(/whyCompany/);
    await owner(async (tx) => {
      const [c] = await tx.select().from(researchCandidates).where(eq(researchCandidates.id, id));
      expect(c.status).toBe("failed");
      expect(c.leasedUntil).toBeNull();
      const logs = await tx.select().from(researchLog).where(eq(researchLog.candidateId, id));
      expect(logs.some((l) => l.error?.includes("whyCompany"))).toBe(true);
      expect(await tx.select().from(prospects)).toHaveLength(0);
    });
    expect(calls(apollo)).toBe(0);
  });

  async function holdSlot(ctx: Ctx, candidateId: string) {
    await owner(async (tx) => {
      await tx.update(researchCandidates).set({ state: { reserved: true } }).where(eq(researchCandidates.id, candidateId));
      await tx.update(researchRunMpcs).set({ found: 1 }).where(eq(researchRunMpcs.id, ctx.runMpcId));
    });
  }
  const statusOf = async (id: string) => (await prospectFor(id)).candidate.status;
  const foundOf = async (ctx: Ctx) => (await owner((tx) => tx.select().from(researchRunMpcs).where(eq(researchRunMpcs.id, ctx.runMpcId))))[0].found;

  test("a freed slot requeues the candidates parked against it", async () => {
    const ctx = await setup({ runMpc: { target: 1 } });
    const apollo = fakeApollo({ match: match({ email: "pat@second.example.net", orgDomain: "second.example.net" }) });
    // The first candidate holds the only slot and will end in Needs research (no established fit).
    const first = await addCandidate(ctx, discovered({ scores: { specialty: 0, seniority: 1, location: 2, hiringSignal: 0 } }));
    const second = await addCandidate(ctx, discovered({ name: "Second Example", domain: "second.example.net" }));
    await holdSlot(ctx, first);

    expect(await processCandidate(a.id, second, deps(apollo))).toBe("parked");
    expect(await processCandidate(a.id, first, deps(apollo))).toBe("done");
    expect((await prospectFor(first)).prospect.codes).toContain("fit_unestablished");
    expect(await statusOf(second)).toBe("queued");
    expect(await foundOf(ctx)).toBe(0);

    expect(await processCandidate(a.id, second, deps(apollo))).toBe("done");
    expect((await prospectFor(second)).prospect.codes).toEqual([]);
    expect((await prospectFor(second)).prospect.bucket).toBe("clean");
    expect(await foundOf(ctx)).toBe(1);
    expect(apollo.matches).toHaveLength(1);
  });

  test("releaseReservation returns the slot and requeues parked candidates", async () => {
    const ctx = await setup({ runMpc: { target: 1 } });
    const holder = await addCandidate(ctx, discovered());
    const waiting = await addCandidate(ctx, discovered({ name: "Second Example", domain: "second.example.net" }));
    await holdSlot(ctx, holder);
    expect(await processCandidate(a.id, waiting, deps(fakeApollo()))).toBe("parked");

    await releaseReservation(a.id, holder);
    expect(await foundOf(ctx)).toBe(0);
    expect(await statusOf(waiting)).toBe("queued");
    const [candidate] = await owner((tx) => tx.select().from(researchCandidates).where(eq(researchCandidates.id, holder)));
    expect((candidate.state as { reserved?: boolean }).reserved).toBe(false);

    // Releasing twice is a no-op.
    await releaseReservation(a.id, holder);
    expect(await foundOf(ctx)).toBe(0);
  });
});
