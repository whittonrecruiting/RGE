import { afterEach, describe, expect, test } from "vitest";
import { companies, companyDomains, firmUniverse, mpcs, prospects, researchRuns } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import { loadKnownFirms, MAX_AVOID, segmentsFor } from "@/lib/research/segments";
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

  test("preview prospects and Needs research prospects do not put a company on the avoid list", async () => {
    const t = await createTestDb();
    close = t.close;
    const [a] = await seedAgencies(t.db, 1);
    const seg = "litigation|phoenix az";
    const mpcId = await asOwner(t.db, async (tx) => {
      const [mpc] = await tx
        .insert(mpcs)
        .values({ agencyId: a.id, ownerUserId: a.recruiterId, headlineRole: "Litigator", location: "Phoenix, AZ" })
        .returning();
      const [daily] = await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: "2026-12-01" }).returning();
      const [preview] = await tx
        .insert(researchRuns)
        .values({ agencyId: a.id, kind: "preview", runDate: "2026-12-01", paidLookups: false, startedBy: a.recruiterId })
        .returning();
      const mk = async (name: string, domain: string) => {
        const [c] = await tx.insert(companies).values({ agencyId: a.id, name }).returning();
        await tx.insert(companyDomains).values({ agencyId: a.id, companyId: c.id, domain });
        await tx.insert(firmUniverse).values({ agencyId: a.id, segment: seg, companyId: c.id, status: "considered" });
        return c.id;
      };
      const previewed = await mk("Previewed Firm", "previewed.example.com");
      const unfit = await mk("Unfit Firm", "unfit.example.com");
      const noEmail = await mk("No Email Firm", "noemail.example.com");
      const flagged = await mk("Flagged Firm", "flagged.example.com");
      const row = (runId: string, companyId: string, bucket: "clean" | "flagged" | "needs_research", codes: string[] = []) => ({
        agencyId: a.id,
        runId,
        mpcId: mpc.id,
        companyId,
        kind: "speculative" as const,
        bucket,
        codes,
        whyCompany: "x",
      });
      await tx.insert(prospects).values([
        row(preview.id, previewed, "clean"),
        row(daily.id, unfit, "needs_research", ["fit_unestablished"]),
        row(daily.id, noEmail, "needs_research", ["no_verified_email"]),
        row(daily.id, flagged, "flagged", ["no_consent"]),
      ]);
      return mpc.id;
    });
    const known = await withAgency(a.id, (tx) => loadKnownFirms(tx, mpcId, [seg]));
    expect(known.avoid.map((r) => r.name)).toEqual(["Flagged Firm"]);
    expect(known.revisit.map((r) => r.name).sort()).toEqual(["No Email Firm", "Previewed Firm", "Unfit Firm"]);
  });

  test("the avoid list holds at most MAX_AVOID companies, most recent first", async () => {
    const t = await createTestDb();
    close = t.close;
    const [a] = await seedAgencies(t.db, 1);
    const seg = "litigation|phoenix az";
    const total = MAX_AVOID + 10;
    const mpcId = await asOwner(t.db, async (tx) => {
      const [mpc] = await tx
        .insert(mpcs)
        .values({ agencyId: a.id, ownerUserId: a.recruiterId, headlineRole: "Litigator", location: "Phoenix, AZ" })
        .returning();
      const [run] = await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: "2026-12-01" }).returning();
      const cs = await tx
        .insert(companies)
        .values(Array.from({ length: total }, (_, i) => ({ agencyId: a.id, name: `Firm ${i}` })))
        .returning();
      await tx.insert(companyDomains).values(cs.map((c, i) => ({ agencyId: a.id, companyId: c.id, domain: `firm${i}.example.com` })));
      // Firm i was prospected i minutes after the first, so the highest numbers are the most recent.
      await tx.insert(prospects).values(
        cs.map((c, i) => ({
          agencyId: a.id,
          runId: run.id,
          mpcId: mpc.id,
          companyId: c.id,
          kind: "speculative" as const,
          bucket: "clean" as const,
          whyCompany: "x",
          createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
        })),
      );
      return mpc.id;
    });
    const known = await withAgency(a.id, (tx) => loadKnownFirms(tx, mpcId, [seg]));
    expect(known.avoid).toHaveLength(MAX_AVOID);
    expect(known.avoid[0]!.name).toBe(`Firm ${total - 1}`);
    expect(known.avoid.map((r) => r.name)).not.toContain("Firm 0");
  });
});
