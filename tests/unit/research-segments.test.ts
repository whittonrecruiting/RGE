import { afterEach, describe, expect, test } from "vitest";
import { companies, companyDomains, firmUniverse, mpcs, prospects, researchRuns } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { loadKnownFirms, segmentsFor } from "@/lib/research/segments";
import { asOwner, createTestDb, seedAgencies } from "../helpers/test-db";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe("segmentsFor", () => {
  test("builds specialty by region keys", () => {
    const out = segmentsFor({ specialtyTags: ["Litigation", "M&A / Corporate"], location: "Phoenix, AZ", targetCities: ["Scottsdale, AZ"] });
    expect(out).toEqual([
      "litigation|phoenix az",
      "litigation|scottsdale az",
      "m a corporate|phoenix az",
      "m a corporate|scottsdale az",
    ]);
  });

  test("uses general when there are no tags", () => {
    expect(segmentsFor({ specialtyTags: [], location: "Phoenix, AZ", targetCities: [] })).toEqual(["general|phoenix az"]);
  });

  test("de-duplicates and caps at 20", () => {
    const tags = Array.from({ length: 30 }, (_, i) => `tag ${i}`);
    expect(segmentsFor({ specialtyTags: tags, location: "Phoenix", targetCities: [] })).toHaveLength(20);
    expect(segmentsFor({ specialtyTags: ["Tax", "tax "], location: "Phoenix", targetCities: ["phoenix"] })).toEqual(["tax|phoenix"]);
  });
});

describe("loadKnownFirms", () => {
  test("excludes companies already prospected for this MPC from revisit", async () => {
    const t = await createTestDb();
    close = t.close;
    const [a] = await seedAgencies(t.db, 1);
    const seg = "litigation|phoenix az";
    const ids = await asOwner(t.db, async (tx) => {
      const [mpc] = await tx
        .insert(mpcs)
        .values({ agencyId: a.id, ownerUserId: a.recruiterId, headlineRole: "Litigator", location: "Phoenix, AZ" })
        .returning();
      const [run] = await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: "2026-12-01" }).returning();
      const mk = async (name: string, domain: string, profile: unknown = null) => {
        const [c] = await tx.insert(companies).values({ agencyId: a.id, name, profile }).returning();
        await tx.insert(companyDomains).values({ agencyId: a.id, companyId: c.id, domain });
        return c.id;
      };
      const seen = await mk("Seen Firm", "seen.example.com");
      const fresh = await mk("Fresh Firm", "fresh.example.com", { whyCompany: "Handles disputes", officeCity: null, employerType: "firm" });
      const bad = await mk("Bad Firm", "bad.example.com");
      const other = await mk("Other Segment", "other.example.com");
      await tx.insert(firmUniverse).values([
        { agencyId: a.id, segment: seg, companyId: seen, status: "considered" },
        { agencyId: a.id, segment: seg, companyId: fresh, status: "considered" },
        { agencyId: a.id, segment: seg, companyId: bad, status: "rejected", reason: "Recruiting firm" },
        { agencyId: a.id, segment: "tax|phoenix az", companyId: other, status: "considered" },
      ]);
      await tx.insert(prospects).values({
        agencyId: a.id,
        runId: run.id,
        mpcId: mpc.id,
        companyId: seen,
        kind: "speculative",
        bucket: "clean",
        whyCompany: "x",
      });
      return { mpcId: mpc.id };
    });
    const known = await withAgency(a.id, (tx) => loadKnownFirms(tx, ids.mpcId, [seg]));
    expect(known.revisit.map((r) => r.name)).toEqual(["Fresh Firm"]);
    expect(known.revisit[0].domain).toBe("fresh.example.com");
    expect(known.revisit[0].profile?.whyCompany).toBe("Handles disputes");
    const avoid = known.avoid.map((r) => r.name).sort();
    expect(avoid).toEqual(["Bad Firm", "Seen Firm"]);
    expect(known.avoid.find((r) => r.name === "Bad Firm")?.reason).toBe("Recruiting firm");
    expect(known.avoid.find((r) => r.name === "Other Segment")).toBeUndefined();
  });
});
