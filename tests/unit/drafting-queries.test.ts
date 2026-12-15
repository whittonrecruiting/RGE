import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  agencySettings,
  companies,
  contacts,
  drafts,
  inboxes,
  mpcs,
  postings,
  prospects,
  researchRuns,
} from "@/db/schema";
import { agencyPendingCount, approvalFeed, pendingCount } from "@/lib/drafting/queries";
import { writeVersion } from "@/lib/drafting/versions";
import { NO_POSTAL_ADDRESS } from "@/lib/drafting/blocked";
import type { DraftParts } from "@/lib/drafting/types";
import type { Member } from "@/lib/auth";
import { asOwner, createTestDb, type TestDb } from "../helpers/test-db";
import { seedMembers, type MemberFixtures } from "../helpers/as-member";

// Monday 2026-12-14 10:00 in Phoenix (UTC-7 all year).
const NOW = new Date("2026-12-14T17:00:00Z");
const EARLIER_TODAY = new Date("2026-12-14T15:00:00Z");
const YESTERDAY = new Date("2026-12-13T20:00:00Z");
const ADDRESS = "100 Example Way, Phoenix, AZ 85001";

let db: TestDb;
let close: (() => Promise<void>) | undefined;
let f: MemberFixtures;
let seq = 0;
let inboxByUser = new Map<string, string>();

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = t.close;
  f = await seedMembers(db);
  seq = 0;
  inboxByUser = new Map();
  await setSettings({ postalAddress: ADDRESS });
});
afterEach(async () => {
  await close?.();
  close = undefined;
});

const setSettings = (values: Record<string, unknown>) =>
  asOwner(db, (tx) =>
    tx
      .insert(agencySettings)
      .values({ agencyId: f.agency.id, values })
      .onConflictDoUpdate({ target: agencySettings.agencyId, set: { values } }),
  );

const PARTS: DraftParts = {
  background: "commercial litigation",
  bullets: [
    { factId: "00000000-0000-4000-8000-000000000001", text: "Six years of commercial litigation" },
    { factId: "00000000-0000-4000-8000-000000000002", text: "First-chaired four jury trials to verdict" },
    { factId: "00000000-0000-4000-8000-000000000003", text: "Argued appeals before the state supreme court" },
  ],
};

type Over = {
  kind?: "advertised" | "speculative";
  flagged?: boolean;
  flagCodes?: string[];
  infoCodes?: string[];
  status?: "pending" | "approved" | "denied" | "held" | "queued";
  decidedAt?: Date | null;
  score?: number;
  name?: string;
  postingUrl?: string;
  heldReason?: string;
  createdAt?: Date;
};

async function seedDraft(owner: Member, o: Over = {}): Promise<string> {
  const n = ++seq;
  const toEmail = `pat${n}@examplefirm${n}.example.com`;
  return asOwner(db, async (tx) => {
    const [mpc] = await tx
      .insert(mpcs)
      .values({ agencyId: f.agency.id, ownerUserId: owner.userId, headlineRole: "Litigation Associate", location: "Phoenix, AZ" })
      .returning();
    const [company] = await tx
      .insert(companies)
      .values({ agencyId: f.agency.id, name: o.name ?? `Example Firm ${n} LLP` })
      .returning();
    const [contact] = await tx
      .insert(contacts)
      .values({ agencyId: f.agency.id, email: toEmail, companyId: company.id, name: "Pat Example", title: "Managing Partner" })
      .returning();
    const [run] = await tx
      .insert(researchRuns)
      .values({ agencyId: f.agency.id, kind: "daily", runDate: "2026-12-14" })
      .onConflictDoNothing()
      .returning();
    const runId = run?.id ?? (await tx.select({ id: researchRuns.id }).from(researchRuns))[0]!.id;
    let postingId: string | null = null;
    if (o.postingUrl) {
      const [p] = await tx
        .insert(postings)
        .values({ agencyId: f.agency.id, companyId: company.id, title: "Litigation Associate", url: o.postingUrl, source: "company_site" })
        .returning();
      postingId = p.id;
    }
    const [prospect] = await tx
      .insert(prospects)
      .values({
        agencyId: f.agency.id,
        runId,
        mpcId: mpc.id,
        companyId: company.id,
        contactId: contact.id,
        postingId,
        kind: o.kind ?? "speculative",
        bucket: o.flagged ? "flagged" : "clean",
        codes: o.flagCodes ?? [],
        scoreTotal: o.score ?? 50,
        emailTier: "T1",
        whyCompany: "Handles commercial litigation.",
        whyPerson: "Leads the litigation group.",
        status: "drafted",
      })
      .returning();
    let inboxId = inboxByUser.get(owner.userId);
    if (!inboxId) {
      const [ib] = await tx
        .insert(inboxes)
        .values({
          agencyId: f.agency.id,
          userId: owner.userId,
          email: `sender.${owner.userId.slice(0, 8)}@searchpartners.example.net`,
          isPrimary: true,
          backfillFrom: new Date("2026-12-01T00:00:00Z"),
        })
        .returning();
      inboxId = ib.id;
      inboxByUser.set(owner.userId, inboxId);
    }
    const [draft] = await tx
      .insert(drafts)
      .values({
        agencyId: f.agency.id,
        prospectId: prospect.id,
        mpcId: mpc.id,
        ownerUserId: owner.userId,
        companyId: company.id,
        contactId: contact.id,
        kind: o.kind ?? "speculative",
        runDate: "2026-12-14",
        flagged: o.flagged ?? false,
        flagCodes: o.flagCodes ?? [],
        infoCodes: o.infoCodes ?? [],
        status: o.status === "held" || o.status === "queued" ? o.status : "pending",
        heldReason: o.heldReason ?? null,
        decidedAt: o.decidedAt ?? null,
        ...(o.createdAt ? { createdAt: o.createdAt } : {}),
      })
      .returning();
    if ((o.status ?? "pending") !== "held" && (o.status ?? "pending") !== "queued") {
      const { versionId } = await writeVersion(
        tx,
        draft.id,
        {
          inboxId,
          toEmail,
          subject: "Litigation Associate?",
          body: "Hi Pat,\n\nA first body.",
          signatureHtml: "<div>Sam Example</div>",
          postalAddress: ADDRESS,
          optOut: "Reply 'stop' and I'll remove you.",
        },
        PARTS,
        "drafting",
        null,
      );
      if (o.status === "approved" || o.status === "denied") {
        await tx
          .update(drafts)
          .set({ status: o.status, decidedAt: o.decidedAt ?? null, approvedVersionId: o.status === "approved" ? versionId : null })
          .where(eq(drafts.id, draft.id));
      }
    }
    return draft.id;
  });
}

describe("approvalFeed", () => {
  test("lists only the member's drafts, flagged first, then advertised by score", async () => {
    const spec = await seedDraft(f.recA, { kind: "speculative", score: 90, name: "Spec High" });
    const advLow = await seedDraft(f.recA, { kind: "advertised", score: 40, name: "Adv Low" });
    const advHigh = await seedDraft(f.recA, { kind: "advertised", score: 70, name: "Adv High" });
    const flaggedSpec = await seedDraft(f.recA, { kind: "speculative", flagged: true, flagCodes: ["no_consent"], score: 10, name: "Flagged" });
    await seedDraft(f.recB, { name: "Someone Else" });
    await seedDraft(f.recA, { status: "queued", name: "Still Queued" });

    const feed = await approvalFeed(f.recA, "all", NOW);
    expect(feed.today).toBe("2026-12-14");
    expect(feed.cards.map((c) => c.draftId)).toEqual([flaggedSpec, advHigh, advLow, spec]);
    const flagged = feed.cards[0]!;
    expect(flagged.flagged).toBe(true);
    expect(flagged.noConsent).toBe(true);
    expect(flagged.flags).toEqual(["No consent is on file to send this candidate"]);
    expect(flagged.companyName).toBe("Flagged");
    expect(flagged.contactName).toBe("Pat Example");
    expect(flagged.mpcHeadline).toBe("Litigation Associate");
    expect(flagged.content.subject).toBe("Litigation Associate?");
    expect(flagged.html).toContain("<p>Hi Pat,<br><br>A first body.</p>");
    expect(flagged.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(flagged.checksPassed.length).toBe(7);
    expect(await pendingCount(f.recA)).toBe(4);
    expect(await pendingCount(f.recB)).toBe(1);
    // The agency count is every member's pending drafts (held, queued and decided ones are not waiting).
    expect(await agencyPendingCount(f.recA)).toBe(5);
    expect(await agencyPendingCount(f.recB)).toBe(5);
  });

  test("filter flagged and speculative narrow the list; counts ignore the filter", async () => {
    await seedDraft(f.recA, { kind: "advertised", name: "Adv" });
    await seedDraft(f.recA, { kind: "speculative", name: "Spec" });
    await seedDraft(f.recA, { kind: "speculative", flagged: true, flagCodes: ["same_contact_recent"], name: "Flag" });
    await seedDraft(f.recA, { status: "approved", decidedAt: EARLIER_TODAY, name: "Done" });
    await seedDraft(f.recA, { status: "denied", decidedAt: EARLIER_TODAY, name: "Nope" });

    const all = await approvalFeed(f.recA, "all", NOW);
    const flagged = await approvalFeed(f.recA, "flagged", NOW);
    const spec = await approvalFeed(f.recA, "speculative", NOW);
    const adv = await approvalFeed(f.recA, "advertised", NOW);
    expect(flagged.cards.map((c) => c.companyName)).toEqual(["Flag"]);
    expect(spec.cards.map((c) => c.companyName).sort()).toEqual(["Done", "Flag", "Nope", "Spec"]);
    expect(adv.cards.map((c) => c.companyName)).toEqual(["Adv"]);
    const counts = { pending: 3, clean: 2, flagged: 1, deniedToday: 1, approvedToday: 1 };
    for (const feed of [all, flagged, spec, adv]) expect(feed.counts).toEqual(counts);
  });

  test("decided today stays listed with its status; decided yesterday does not", async () => {
    const today = await seedDraft(f.recA, { status: "approved", decidedAt: EARLIER_TODAY, name: "Today" });
    await seedDraft(f.recA, { status: "denied", decidedAt: YESTERDAY, name: "Yesterday" });
    const feed = await approvalFeed(f.recA, "all", NOW);
    expect(feed.cards.map((c) => [c.draftId, c.status])).toEqual([[today, "approved"]]);
    expect(feed.cards[0]!.decidedAt).toEqual(EARLIER_TODAY);
    expect(feed.counts.approvedToday).toBe(1);
    expect(feed.counts.deniedToday).toBe(0);
  });

  test("shows the posting link, held drafts and the info lines", async () => {
    await seedDraft(f.recA, { kind: "advertised", postingUrl: "https://careers.example.com/jobs/1", infoCodes: ["large_firm_other_contact"], name: "Adv" });
    await seedDraft(f.recA, { kind: "advertised", postingUrl: "javascript:alert(1)", name: "Bad Link" });
    const held = await seedDraft(f.recA, { status: "held", heldReason: "No first name for this contact.", name: "Held Firm" });
    await seedDraft(f.recB, { status: "held", heldReason: "Not mine.", name: "Other Held" });
    const feed = await approvalFeed(f.recA, "all", NOW);
    const adv = feed.cards.find((c) => c.companyName === "Adv")!;
    expect(adv.postingUrl).toBe("https://careers.example.com/jobs/1");
    expect(adv.infos).toEqual(["Another contact at a large firm was emailed; allowed"]);
    expect(feed.cards.find((c) => c.companyName === "Bad Link")!.postingUrl).toBeNull();
    expect(feed.held).toEqual([{ draftId: held, companyName: "Held Firm", reason: "No first name for this contact." }]);
    expect(feed.cards.map((c) => c.companyName)).not.toContain("Held Firm");
  });

  test("blocked says why when the postal address is missing", async () => {
    await setSettings({});
    await seedDraft(f.recA);
    const feed = await approvalFeed(f.recA, "all", NOW);
    expect(feed.blocked).toBe(NO_POSTAL_ADDRESS);
    await setSettings({ postalAddress: ADDRESS });
    expect((await approvalFeed(f.recA, "all", NOW)).blocked).toBeNull();
  });

  test("drafts of a removed or placed MPC leave the feed and the counts", async () => {
    const keep = await seedDraft(f.recA, { name: "Active" });
    const gone = await seedDraft(f.recA, { name: "Removed" });
    const done = await seedDraft(f.recA, { name: "Placed" });
    const heldGone = await seedDraft(f.recA, { status: "held", heldReason: "No first name for this contact.", name: "Held Removed" });
    await asOwner(db, async (tx) => {
      for (const [id, status] of [[gone, "removed"], [done, "placed"], [heldGone, "removed"]] as const) {
        const [d] = await tx.select({ mpcId: drafts.mpcId }).from(drafts).where(eq(drafts.id, id));
        await tx.update(mpcs).set({ status }).where(eq(mpcs.id, d!.mpcId));
      }
    });
    const feed = await approvalFeed(f.recA, "all", NOW);
    expect(feed.cards.map((c) => c.draftId)).toEqual([keep]);
    expect(feed.held).toEqual([]);
    expect(feed.counts.pending).toBe(1);
    expect(await pendingCount(f.recA)).toBe(1);
    expect(await agencyPendingCount(f.recA)).toBe(1);
  });
});
