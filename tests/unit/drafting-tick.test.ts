import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agencySettings, companies, contacts, drafts, mpcs, prospects, researchRuns } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import type { GenerateFn } from "@/lib/ai/models";
import type { DraftOutcome } from "@/lib/drafting/draft-prospect";
import { DRAFT_FAILED, DRAFT_LEASE_MS, DRAFT_MAX_ATTEMPTS, DRAFT_MIN_MS, draftingBlocked, runDraftingTick } from "@/lib/drafting/tick";
import { maxDuration } from "@/app/api/cron/drafting/route";
import { DEFAULT_SETTINGS } from "@/lib/settings-defaults";
import { asOwner, createTestDb, seedAgencies, type SeededAgency, type TestDb } from "../helpers/test-db";

const NOW = new Date("2026-12-14T15:00:00Z");
const FAR = () => Date.now() + 600_000;
const generate = (async () => undefined) as unknown as GenerateFn;

let db: TestDb;
let close: (() => Promise<void>) | undefined;
let a: SeededAgency;
let seq = 0;

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = t.close;
  [a] = await seedAgencies(db, 1);
  seq = 0;
});

afterEach(async () => {
  await close?.();
  close = undefined;
});

const setSettings = (agencyId: string, values: Record<string, unknown>) =>
  asOwner(db, (tx) =>
    tx.insert(agencySettings).values({ agencyId, values }).onConflictDoUpdate({ target: agencySettings.agencyId, set: { values } }),
  );

async function runFor(agencyId: string, kind: "daily" | "preview", runDate = "2026-12-14") {
  return asOwner(db, async (tx) => {
    const [r] = await tx
      .insert(researchRuns)
      .values({ agencyId, kind, runDate, paidLookups: kind === "daily" })
      .returning({ id: researchRuns.id });
    return r!.id;
  });
}

async function prospect(agency: SeededAgency, runId: string, o: { bucket?: "clean" | "flagged" | "drop" | "needs_research"; status?: string } = {}) {
  const n = ++seq;
  return asOwner(db, async (tx) => {
    const [mpc] = await tx
      .insert(mpcs)
      .values({ agencyId: agency.id, ownerUserId: agency.recruiterId, headlineRole: "Litigation Associate", location: "Phoenix, AZ" })
      .returning({ id: mpcs.id });
    const [company] = await tx.insert(companies).values({ agencyId: agency.id, name: `Example Firm ${n}` }).returning({ id: companies.id });
    const [contact] = await tx
      .insert(contacts)
      .values({ agencyId: agency.id, email: `pat${n}@examplefirm${n}.example.com`, companyId: company!.id, name: "Pat Example" })
      .returning({ id: contacts.id });
    const [p] = await tx
      .insert(prospects)
      .values({
        agencyId: agency.id,
        runId,
        mpcId: mpc!.id,
        companyId: company!.id,
        contactId: contact!.id,
        kind: "speculative",
        bucket: o.bucket ?? "clean",
        codes: o.bucket === "flagged" ? ["large_firm_repeat"] : [],
        infos: ["info_a"],
        status: o.status ?? "open",
        whyCompany: "Handles commercial litigation.",
      })
      .returning({ id: prospects.id });
    return { prospectId: p!.id, mpcId: mpc!.id, companyId: company!.id, contactId: contact!.id };
  });
}

const allDrafts = () => withAgency(a.id, (tx) => tx.select().from(drafts).orderBy(drafts.createdAt));

const stub = (outcome: DraftOutcome | Error | (() => DraftOutcome)) =>
  vi.fn(async () => {
    const o = typeof outcome === "function" ? outcome() : outcome;
    if (o instanceof Error) throw o;
    return o;
  });

describe("draftingBlocked", () => {
  test("names the missing postal address or the bad template, else null", () => {
    const base = { ...DEFAULT_SETTINGS, postalAddress: "100 Example Way, Phoenix, AZ 85001" };
    expect(draftingBlocked(base)).toBeNull();
    expect(draftingBlocked({ ...base, postalAddress: "  " })).toBe("Drafting is waiting: add the agency postal address in Settings.");
    expect(draftingBlocked({ ...base, postalAddress: null })).toBe("Drafting is waiting: add the agency postal address in Settings.");
    expect(draftingBlocked({ ...base, templates: { ...base.templates, pitch: "Hi [First Name]\n[bullet]\n[bullet]" } })).toBe(
      "The pitch template needs three [bullet] lines. Fix it in Settings.",
    );
  });
});

describe("runDraftingTick", () => {
  test("enqueues only open clean and flagged prospects from daily runs, once", async () => {
    await setSettings(a.id, { postalAddress: "100 Example Way, Phoenix, AZ 85001" });
    const daily = await runFor(a.id, "daily");
    const preview = await runFor(a.id, "preview");
    const clean = await prospect(a, daily, { bucket: "clean" });
    const flagged = await prospect(a, daily, { bucket: "flagged" });
    await prospect(a, daily, { bucket: "drop" });
    await prospect(a, daily, { bucket: "needs_research" });
    await prospect(a, daily, { bucket: "clean", status: "dismissed" });
    await prospect(a, daily, { bucket: "clean", status: "drafted" });
    await prospect(a, preview, { bucket: "clean" });

    const draftProspect = stub("pending");
    const r1 = await runDraftingTick(FAR(), { generate, now: () => NOW, draftProspect });
    expect(r1).toEqual({ agencies: 1, drafted: 2 });
    const rows = await allDrafts();
    expect(rows.map((d) => d.prospectId).sort()).toEqual([clean.prospectId, flagged.prospectId].sort());
    const f = rows.find((d) => d.prospectId === flagged.prospectId)!;
    expect(f).toMatchObject({ flagged: true, flagCodes: ["large_firm_repeat"], infoCodes: ["info_a"], kind: "speculative", ownerUserId: a.recruiterId, runDate: "2026-12-14", mpcId: flagged.mpcId, companyId: flagged.companyId, contactId: flagged.contactId });
    expect(rows.find((d) => d.prospectId === clean.prospectId)).toMatchObject({ flagged: false, flagCodes: [], status: "queued" });

    // A second tick queues nothing new.
    await runDraftingTick(FAR(), { generate, now: () => NOW, draftProspect: stub("pending") });
    expect(await allDrafts()).toHaveLength(2);
  });

  test("two concurrent ticks never claim the same draft", async () => {
    await setSettings(a.id, { postalAddress: "100 Example Way, Phoenix, AZ 85001" });
    const daily = await runFor(a.id, "daily");
    for (let i = 0; i < 6; i++) await prospect(a, daily);
    const seen: string[] = [];
    const draftProspect = vi.fn(async (_agency: string, draftId: string) => {
      seen.push(draftId);
      await new Promise((r) => setTimeout(r, 20));
      return "pending" as const;
    });
    const deps = { generate, now: () => NOW, draftProspect };
    const [r1, r2] = await Promise.all([runDraftingTick(FAR(), deps), runDraftingTick(FAR(), deps)]);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    expect(r1.drafted + r2.drafted).toBe(6);
  });

  test("skips an agency with no postal address and queues nothing", async () => {
    const daily = await runFor(a.id, "daily");
    await prospect(a, daily);
    const draftProspect = stub("pending");
    expect(await runDraftingTick(FAR(), { generate, now: () => NOW, draftProspect })).toEqual({ agencies: 1, drafted: 0 });
    expect(await allDrafts()).toHaveLength(0);
    expect(draftProspect).not.toHaveBeenCalled();

    await setSettings(a.id, { postalAddress: "100 Example Way, Phoenix, AZ 85001", templates: { pitch: "Hi [First Name]\n[bullet]" } });
    await runDraftingTick(FAR(), { generate, now: () => NOW, draftProspect });
    expect(await allDrafts()).toHaveLength(0);
  });

  test("a claimed draft is leased for the cron function's full maxDuration", async () => {
    expect(DRAFT_LEASE_MS).toBe(maxDuration * 1000);
    await setSettings(a.id, { postalAddress: "100 Example Way, Phoenix, AZ 85001" });
    const daily = await runFor(a.id, "daily");
    await prospect(a, daily);
    let leasedFor = 0;
    const draftProspect = vi.fn(async (_agencyId: string, draftId: string) => {
      const [d] = await asOwner(db, (tx) => tx.select().from(drafts).where(eq(drafts.id, draftId)));
      leasedFor = d!.leasedUntil!.getTime() - Date.now();
      return "waiting" as DraftOutcome;
    });
    await runDraftingTick(FAR(), { generate, now: () => NOW, draftProspect });
    expect(draftProspect).toHaveBeenCalledTimes(1);
    expect(leasedFor).toBeGreaterThan(280_000);
    expect(leasedFor).toBeLessThanOrEqual(300_000);
  });

  test("a draft that keeps returning retry is held after three attempts", async () => {
    await setSettings(a.id, { postalAddress: "100 Example Way, Phoenix, AZ 85001" });
    const daily = await runFor(a.id, "daily");
    await prospect(a, daily);
    const draftProspect = stub("retry");
    let t = NOW.getTime();
    for (let i = 1; i <= DRAFT_MAX_ATTEMPTS; i++) {
      await runDraftingTick(FAR(), { generate, now: () => new Date(t), draftProspect });
      const [d] = await allDrafts();
      expect(d!.attempts).toBe(i);
      if (i < DRAFT_MAX_ATTEMPTS) {
        expect(d!.status).toBe("queued");
        expect(d!.nextAttemptAt!.getTime()).toBe(t + 60_000);
        // Not due yet: the same instant claims nothing.
        await runDraftingTick(FAR(), { generate, now: () => new Date(t), draftProspect });
        expect(draftProspect).toHaveBeenCalledTimes(i);
      }
      t += 61_000;
    }
    const [held] = await allDrafts();
    expect(held).toMatchObject({ status: "held", heldReason: DRAFT_FAILED, leasedUntil: null });
    await runDraftingTick(FAR(), { generate, now: () => new Date(t), draftProspect });
    expect(draftProspect).toHaveBeenCalledTimes(DRAFT_MAX_ATTEMPTS);
  });

  test("waiting backs off five minutes without an attempt, and a thrown error counts as a retry", async () => {
    await setSettings(a.id, { postalAddress: "100 Example Way, Phoenix, AZ 85001" });
    const daily = await runFor(a.id, "daily");
    await prospect(a, daily);
    await runDraftingTick(FAR(), { generate, now: () => NOW, draftProspect: stub("waiting") });
    let [d] = await allDrafts();
    expect(d).toMatchObject({ status: "queued", attempts: 0, leasedUntil: null });
    expect(d!.nextAttemptAt!.getTime()).toBe(NOW.getTime() + 300_000);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const later = new Date(NOW.getTime() + 301_000);
    await runDraftingTick(FAR(), { generate, now: () => later, draftProspect: stub(new TypeError("secret detail pat1@example.com")) });
    [d] = await allDrafts();
    expect(d).toMatchObject({ status: "queued", attempts: 1 });
    expect(d!.nextAttemptAt!.getTime()).toBe(later.getTime() + 60_000);
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("secret detail");
    warn.mockRestore();
  });

  test("a held outcome leaves the backoff alone (the attempt was counted at claim)", async () => {
    await setSettings(a.id, { postalAddress: "100 Example Way, Phoenix, AZ 85001" });
    const daily = await runFor(a.id, "daily");
    await prospect(a, daily);
    await runDraftingTick(FAR(), { generate, now: () => NOW, draftProspect: stub("held") });
    const [d] = await allDrafts();
    expect(d).toMatchObject({ attempts: 1, nextAttemptAt: null });
  });

  test("a queued draft past its attempts with an expired lease is held without a model call", async () => {
    await setSettings(a.id, { postalAddress: "100 Example Way, Phoenix, AZ 85001" });
    const daily = await runFor(a.id, "daily");
    const p = await prospect(a, daily);
    await asOwner(db, (tx) =>
      tx.insert(drafts).values({
        agencyId: a.id,
        prospectId: p.prospectId,
        mpcId: p.mpcId,
        ownerUserId: a.recruiterId,
        companyId: p.companyId,
        contactId: p.contactId,
        kind: "speculative",
        runDate: "2026-12-14",
        attempts: DRAFT_MAX_ATTEMPTS,
        leasedUntil: new Date(NOW.getTime() - 3_600_000),
      }),
    );
    const draftProspect = stub("pending");
    await runDraftingTick(FAR(), { generate, now: () => NOW, draftProspect });
    expect(draftProspect).not.toHaveBeenCalled();
    const [d] = await allDrafts();
    expect(d).toMatchObject({ status: "held", heldReason: DRAFT_FAILED, leasedUntil: null });
  });

  test("no draft is claimed with less than the minimum time left before the deadline", async () => {
    await setSettings(a.id, { postalAddress: "100 Example Way, Phoenix, AZ 85001" });
    const daily = await runFor(a.id, "daily");
    await prospect(a, daily);
    const draftProspect = stub("pending");
    const r = await runDraftingTick(Date.now() + DRAFT_MIN_MS - 5_000, { generate, now: () => NOW, draftProspect });
    expect(r).toEqual({ agencies: 1, drafted: 0 });
    expect(draftProspect).not.toHaveBeenCalled();
    const ok = await runDraftingTick(FAR(), { generate, now: () => NOW, draftProspect });
    expect(ok.drafted).toBe(1);
  });
});
