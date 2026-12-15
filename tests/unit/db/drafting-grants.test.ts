import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { approvalDecisions, companies, draftVersions, drafts, inboxes, mpcs, prospects, researchRuns } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import type { Tx } from "@/db/client";
import { createTestDb, seedAgencies } from "../../helpers/test-db";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

// Drizzle wraps driver errors ("Failed query: ..."); the Postgres message is on the cause.
const rejectsWith = (p: Promise<unknown>, re: RegExp) =>
  expect(p).rejects.toSatisfy((e: unknown) => re.test(String((e as { cause?: { message?: string } }).cause?.message ?? e)));

async function setup() {
  const t = await createTestDb();
  close = t.close;
  const [a, b] = await seedAgencies(t.db, 2);
  return { a, b };
}

type Seed = Awaited<ReturnType<typeof setup>>["a"];

/** One MPC, company, run, prospect and inbox, so a draft can be inserted. */
async function seedDraftParts(tx: Tx, a: Seed, key: string) {
  const [mpc] = await tx
    .insert(mpcs)
    .values({ agencyId: a.id, ownerUserId: a.recruiterId, headlineRole: "Litigator", location: "Phoenix, AZ" })
    .returning();
  const [company] = await tx.insert(companies).values({ agencyId: a.id, name: `Example Firm ${key}` }).returning();
  const [run] = await tx.insert(researchRuns).values({ agencyId: a.id, kind: "daily", runDate: "2026-12-01" }).returning();
  const [prospect] = await tx
    .insert(prospects)
    .values({ agencyId: a.id, runId: run.id, mpcId: mpc.id, companyId: company.id, kind: "speculative", bucket: "clean", whyCompany: "Handles similar litigation." })
    .returning();
  const [inbox] = await tx
    .insert(inboxes)
    .values({ agencyId: a.id, userId: a.recruiterId, email: `rec-${key}@example.org`, status: "connected", backfillFrom: new Date("2025-11-01T00:00:00Z") })
    .returning();
  return { mpc, company, prospect, inbox };
}

const draftRow = (a: Seed, p: Awaited<ReturnType<typeof seedDraftParts>>) => ({
  agencyId: a.id,
  prospectId: p.prospect.id,
  mpcId: p.mpc.id,
  ownerUserId: a.recruiterId,
  companyId: p.company.id,
  kind: "speculative" as const,
  runDate: "2026-12-01",
});

const versionRow = (a: Seed, draftId: string, inboxId: string) => ({
  agencyId: a.id,
  draftId,
  number: 1,
  inboxId,
  toEmail: "lee@example.com",
  subject: "Litigation associate?",
  body: "Hi Lee,\n\nBody.",
  postalAddress: "1 Example Way, Phoenix, AZ",
  optOut: "Reply stop to opt out.",
  background: "A litigator",
  bullets: [{ factId: "f1", text: "Led a trial" }],
  contentHash: "abc",
  source: "drafting",
});

describe("drafting grants", () => {
  test("draft_versions and approval_decisions are insert and select only for rge_app", async () => {
    const { a } = await setup();
    const { draft, version } = await withAgency(a.id, async (tx) => {
      const p = await seedDraftParts(tx, a, "1");
      const [draft] = await tx.insert(drafts).values(draftRow(a, p)).returning();
      const [version] = await tx.insert(draftVersions).values(versionRow(a, draft.id, p.inbox.id)).returning();
      await tx.insert(approvalDecisions).values({
        agencyId: a.id,
        draftId: draft.id,
        versionId: version.id,
        contentHash: "abc",
        decision: "approve",
        userId: a.recruiterId,
      });
      return { draft, version };
    });
    expect(draft.status).toBe("queued");
    expect(await withAgency(a.id, (tx) => tx.select().from(draftVersions))).toHaveLength(1);
    expect(await withAgency(a.id, (tx) => tx.select().from(approvalDecisions))).toHaveLength(1);
    // Each attempt runs in its own transaction: a permission error aborts the transaction.
    await rejectsWith(withAgency(a.id, (tx) => tx.update(draftVersions).set({ subject: "x" })), /permission denied/);
    await rejectsWith(withAgency(a.id, (tx) => tx.delete(draftVersions)), /permission denied/);
    await rejectsWith(withAgency(a.id, (tx) => tx.update(approvalDecisions).set({ decision: "deny" })), /permission denied/);
    await rejectsWith(withAgency(a.id, (tx) => tx.delete(approvalDecisions)), /permission denied/);
    expect(await withAgency(a.id, (tx) => tx.select().from(draftVersions).where(eq(draftVersions.id, version.id)))).toHaveLength(1);
    expect(await withAgency(a.id, (tx) => tx.select().from(approvalDecisions))).toHaveLength(1);
  });

  test("drafts allow INSERT, SELECT and UPDATE", async () => {
    const { a } = await setup();
    await withAgency(a.id, async (tx) => {
      const p = await seedDraftParts(tx, a, "1");
      await tx.insert(drafts).values(draftRow(a, p));
    });
    const updated = await withAgency(a.id, (tx) => tx.update(drafts).set({ status: "pending" }).returning());
    expect(updated.map((d) => d.status)).toEqual(["pending"]);
  });

  test("DELETE of a pending draft removes no row; DELETE of a queued draft removes it", async () => {
    const { a } = await setup();
    await withAgency(a.id, async (tx) => {
      const p = await seedDraftParts(tx, a, "1");
      await tx.insert(drafts).values({ ...draftRow(a, p), status: "pending" });
    });
    expect(await withAgency(a.id, (tx) => tx.delete(drafts).returning())).toHaveLength(0);
    expect(await withAgency(a.id, (tx) => tx.select().from(drafts))).toHaveLength(1);
    await withAgency(a.id, (tx) => tx.update(drafts).set({ status: "queued" }));
    expect(await withAgency(a.id, (tx) => tx.delete(drafts).returning())).toHaveLength(1);
    expect(await withAgency(a.id, (tx) => tx.select().from(drafts))).toHaveLength(0);
  });

  test("every non-queued status is protected from DELETE", async () => {
    const { a } = await setup();
    await withAgency(a.id, async (tx) => {
      const p = await seedDraftParts(tx, a, "1");
      await tx.insert(drafts).values({ ...draftRow(a, p), status: "approved" });
    });
    for (const status of ["approved", "denied", "held"] as const) {
      await withAgency(a.id, (tx) => tx.update(drafts).set({ status }));
      expect(await withAgency(a.id, (tx) => tx.delete(drafts).returning())).toHaveLength(0);
    }
  });

  test("a draft is unique per prospect", async () => {
    const { a } = await setup();
    const p = await withAgency(a.id, async (tx) => {
      const parts = await seedDraftParts(tx, a, "1");
      await tx.insert(drafts).values(draftRow(a, parts));
      return parts;
    });
    await rejectsWith(withAgency(a.id, (tx) => tx.insert(drafts).values(draftRow(a, p))), /duplicate key|unique/);
  });

  test("version numbers are unique per draft and the source is checked", async () => {
    const { a } = await setup();
    const { draft, p } = await withAgency(a.id, async (tx) => {
      const p = await seedDraftParts(tx, a, "1");
      const [draft] = await tx.insert(drafts).values(draftRow(a, p)).returning();
      await tx.insert(draftVersions).values(versionRow(a, draft.id, p.inbox.id));
      return { draft, p };
    });
    await rejectsWith(withAgency(a.id, (tx) => tx.insert(draftVersions).values(versionRow(a, draft.id, p.inbox.id))), /duplicate key|unique/);
    await rejectsWith(
      withAgency(a.id, (tx) => tx.insert(draftVersions).values({ ...versionRow(a, draft.id, p.inbox.id), number: 2, source: "model" })),
      /draft_versions_source_valid|check constraint/,
    );
  });

  test("a decision must be approve, deny or undo", async () => {
    const { a } = await setup();
    const { draft, version } = await withAgency(a.id, async (tx) => {
      const p = await seedDraftParts(tx, a, "1");
      const [draft] = await tx.insert(drafts).values(draftRow(a, p)).returning();
      const [version] = await tx.insert(draftVersions).values(versionRow(a, draft.id, p.inbox.id)).returning();
      return { draft, version };
    });
    await rejectsWith(
      withAgency(a.id, (tx) =>
        tx.insert(approvalDecisions).values({ agencyId: a.id, draftId: draft.id, versionId: version.id, contentHash: "abc", decision: "send", userId: a.recruiterId }),
      ),
      /approval_decisions_decision_valid|check constraint/,
    );
  });

  test("an MPC approval mode must be manual or auto when set", async () => {
    const { a } = await setup();
    await withAgency(a.id, async (tx) => {
      await tx.insert(mpcs).values({ agencyId: a.id, ownerUserId: a.recruiterId, headlineRole: "Nurse", location: "Austin, TX", approvalMode: "auto" });
      await tx.insert(mpcs).values({ agencyId: a.id, ownerUserId: a.recruiterId, headlineRole: "Nurse", location: "Austin, TX" });
    });
    await rejectsWith(
      withAgency(a.id, (tx) => tx.insert(mpcs).values({ agencyId: a.id, ownerUserId: a.recruiterId, headlineRole: "X", location: "Y", approvalMode: "sometimes" })),
      /mpcs_approval_mode_valid|check constraint/,
    );
  });

  test("agency B cannot see agency A's drafts or link to them", async () => {
    const { a, b } = await setup();
    const { draft, version } = await withAgency(a.id, async (tx) => {
      const p = await seedDraftParts(tx, a, "a");
      const [draft] = await tx.insert(drafts).values(draftRow(a, p)).returning();
      const [version] = await tx.insert(draftVersions).values(versionRow(a, draft.id, p.inbox.id)).returning();
      await tx.insert(approvalDecisions).values({ agencyId: a.id, draftId: draft.id, versionId: version.id, contentHash: "abc", decision: "approve", userId: a.recruiterId });
      return { draft, version };
    });
    for (const table of [drafts, draftVersions, approvalDecisions]) {
      expect(await withAgency(b.id, (tx) => tx.select().from(table))).toHaveLength(0);
    }
    await rejectsWith(
      withAgency(b.id, (tx) =>
        tx.insert(approvalDecisions).values({ agencyId: b.id, draftId: draft.id, versionId: version.id, contentHash: "abc", decision: "deny", userId: b.recruiterId }),
      ),
      /foreign key/,
    );
    expect(await withAgency(b.id, (tx) => tx.delete(drafts).returning())).toHaveLength(0);
  });

  test("rls.sql equals the concatenation of the rls migrations", () => {
    const dir = join(process.cwd(), "drizzle");
    const normalize = (s: string) => s.replace(/\r\n/g, "\n").trim();
    const combined = readdirSync(dir)
      .filter((f) => /^\d{4}_rls.*\.sql$/.test(f))
      .sort()
      .map((f) => normalize(readFileSync(join(dir, f), "utf8")))
      .join("\n\n");
    expect(combined).toBe(normalize(readFileSync(join(process.cwd(), "src/db/rls.sql"), "utf8")));
  });
});
