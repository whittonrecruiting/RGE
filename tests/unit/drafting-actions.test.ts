import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import {
  agencySettings,
  approvalDecisions,
  companies,
  companyDomains,
  contacts,
  draftVersions,
  drafts,
  inboxes,
  ledgerEvents,
  memberships,
  mpcFacts,
  mpcRestrictions,
  mpcs,
  prospects,
  researchRuns,
} from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import {
  approveAll,
  approveDraft,
  denyAll,
  denyDraft,
  retryHeld,
  setMpcApprovalMode,
  undoDecision,
} from "@/lib/drafting/actions";
import { AUTO_OWNER_ONLY, DRAFT_CHANGED, MPC_INACTIVE, NOT_WAITING } from "@/lib/drafting/types";
import { reassignMpc } from "@/lib/mpc/actions";
import { MODELS, type GenerateFn } from "@/lib/ai/models";
import { runDraftingTick } from "@/lib/drafting/tick";
import { removeMember } from "@/lib/team/actions";
import { setTeamClerk, type TeamClerk } from "@/lib/team/clerk-client";
import { renderDraft } from "@/lib/drafting/render";
import { approvedContent, writeVersion } from "@/lib/drafting/versions";
import type { DraftContent, DraftParts } from "@/lib/drafting/types";
import type { Member } from "@/lib/auth";
import { APPROVAL_AUTO_WARNING, DEFAULT_SETTINGS } from "@/lib/settings-defaults";
import { asOwner, createTestDb, type TestDb } from "../helpers/test-db";
import { asMember, seedMembers, type MemberFixtures } from "../helpers/as-member";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let db: TestDb;
let close: (() => Promise<void>) | undefined;
let f: MemberFixtures;
let seq = 0;

beforeEach(async () => {
  const t = await createTestDb();
  db = t.db;
  close = t.close;
  f = await seedMembers(db);
  seq = 0;
});
afterEach(async () => {
  await close?.();
  close = undefined;
});

const POSTAL = "100 Example Way, Phoenix, AZ 85001";
const OPT_OUT = DEFAULT_SETTINGS.templates.optOut;
const FACT_TEXTS = [
  "Handled commercial litigation for six years",
  "First-chaired four jury trials to verdict",
  "Argued appeals before the state supreme court",
];
const BULLET_TEXTS = ["Six years of commercial litigation", "First-chaired four jury trials to verdict", "Argued appeals before the state supreme court"];

/** The pitch email the default template renders for these parts. */
function render(inboxId: string, toEmail: string, parts: DraftParts): DraftContent {
  const r = renderDraft({
    template: DEFAULT_SETTINGS.templates.pitch,
    kind: "speculative",
    subjectSource: "Litigation Associate",
    firstName: "Pat",
    location: "Phoenix, AZ",
    roleType: "Litigation Associate",
    background: parts.background,
    bullets: parts.bullets.map((b) => b.text),
    inboxId,
    toEmail,
    signatureHtml: "<div>Sam Example</div>",
    postalAddress: POSTAL,
    optOut: OPT_OUT,
  });
  if (!r.ok) throw new Error(r.error);
  return r.content;
}

type Seeded = {
  draftId: string;
  mpcId: string;
  prospectId: string;
  hash: string;
  versionId: string;
  inboxId: string;
  toEmail: string;
  parts: DraftParts;
};

/** One pending draft with one version that passes the draft guard, owned by `owner`. */
async function seedDraft(owner: Member, o: { flagged?: boolean; status?: "pending" | "held" } = {}): Promise<Seeded> {
  const n = ++seq;
  const domain = `examplefirm${n}.example.com`;
  const toEmail = `pat${n}@${domain}`;
  return asOwner(db, async (tx) => {
    await tx
      .insert(agencySettings)
      .values({ agencyId: f.agency.id, values: { postalAddress: POSTAL } })
      .onConflictDoNothing();
    const [mpc] = await tx
      .insert(mpcs)
      .values({ agencyId: f.agency.id, ownerUserId: owner.userId, headlineRole: "Litigation Associate", location: "Phoenix, AZ", yearsExperience: 6 })
      .returning();
    const factIds: string[] = [];
    for (const text of FACT_TEXTS) {
      const [row] = await tx.insert(mpcFacts).values({ agencyId: f.agency.id, mpcId: mpc.id, text, sourceKind: "notes" }).returning();
      factIds.push(row.id);
    }
    const parts: DraftParts = {
      background: "commercial litigation and trial",
      bullets: BULLET_TEXTS.map((text, i) => ({ factId: factIds[i]!, text })),
    };
    const [company] = await tx.insert(companies).values({ agencyId: f.agency.id, name: `Example Firm ${n} LLP` }).returning();
    await tx.insert(companyDomains).values({ agencyId: f.agency.id, companyId: company.id, domain });
    const [contact] = await tx
      .insert(contacts)
      .values({ agencyId: f.agency.id, email: toEmail, companyId: company.id, name: "Pat Example" })
      .returning();
    const [run] = await tx
      .insert(researchRuns)
      .values({ agencyId: f.agency.id, kind: "daily", runDate: "2026-12-14" })
      .onConflictDoNothing()
      .returning();
    const runId = run?.id ?? (await tx.select({ id: researchRuns.id }).from(researchRuns))[0]!.id;
    const [prospect] = await tx
      .insert(prospects)
      .values({
        agencyId: f.agency.id,
        runId,
        mpcId: mpc.id,
        companyId: company.id,
        contactId: contact.id,
        kind: "speculative",
        bucket: o.flagged ? "flagged" : "clean",
        codes: o.flagged ? ["no_consent"] : [],
        whyCompany: "Handles commercial litigation.",
        status: "drafted",
      })
      .returning();
    const existing = await tx.select({ id: inboxes.id }).from(inboxes).where(eq(inboxes.userId, owner.userId));
    const inboxId =
      existing[0]?.id ??
      (
        await tx
          .insert(inboxes)
          .values({
            agencyId: f.agency.id,
            userId: owner.userId,
            email: `sender.${owner.userId.slice(0, 8)}@searchpartners.example.net`,
            isPrimary: true,
            backfillFrom: new Date("2026-12-01T00:00:00Z"),
          })
          .returning()
      )[0]!.id;
    const [draft] = await tx
      .insert(drafts)
      .values({
        agencyId: f.agency.id,
        prospectId: prospect.id,
        mpcId: mpc.id,
        ownerUserId: owner.userId,
        companyId: company.id,
        contactId: contact.id,
        kind: "speculative",
        runDate: "2026-12-14",
        flagged: o.flagged ?? false,
        flagCodes: o.flagged ? ["no_consent"] : [],
      })
      .returning();
    const { versionId, hash } = await writeVersion(tx, draft.id, render(inboxId, toEmail, parts), parts, "drafting", null);
    await tx
      .update(drafts)
      .set({ status: o.status ?? "pending", heldReason: o.status === "held" ? "No first name for this contact." : null, attempts: o.status === "held" ? 2 : 0 })
      .where(eq(drafts.id, draft.id));
    return { draftId: draft.id, mpcId: mpc.id, prospectId: prospect.id, hash, versionId, inboxId, toEmail, parts };
  });
}

/** An Ask RGE style edit: a new version with a different background phrase that still passes the guard. */
async function edit(s: Seeded, background = "commercial litigation and appeals"): Promise<{ versionId: string; hash: string }> {
  const parts = { ...s.parts, background };
  return withAgency(f.agency.id, (tx) => writeVersion(tx, s.draftId, render(s.inboxId, s.toEmail, parts), parts, "ask_rge", f.recA.userId));
}

const draftRow = (id: string) => asOwner(db, async (tx) => (await tx.select().from(drafts).where(eq(drafts.id, id)))[0]!);
const decisionsOf = (id: string) =>
  asOwner(db, (tx) => tx.select().from(approvalDecisions).where(eq(approvalDecisions.draftId, id)).orderBy(asc(approvalDecisions.createdAt)));
const ledger = () => asOwner(db, (tx) => tx.select().from(ledgerEvents).orderBy(asc(ledgerEvents.createdAt)));
const decisionEvents = async () => (await ledger()).filter((e) => e.type === "approved" || e.type === "denied");

describe("approveDraft", () => {
  test("approve with a stale hash is refused and an edit after approval voids it", async () => {
    const s = await seedDraft(f.recA);

    // A hash that was never this draft's is refused and changes nothing.
    expect(await asMember(f.recA, () => approveDraft(s.draftId, "0".repeat(64)))).toEqual({ ok: false, error: DRAFT_CHANGED });
    expect((await draftRow(s.draftId)).status).toBe("pending");
    expect(await decisionsOf(s.draftId)).toHaveLength(0);

    // Approving the version on screen works and ties the approval to that exact version.
    expect(await asMember(f.recA, () => approveDraft(s.draftId, s.hash))).toEqual({ ok: true });
    let row = await draftRow(s.draftId);
    expect(row.status).toBe("approved");
    expect(row.approvedVersionId).toBe(s.versionId);
    expect(row.currentVersionId).toBe(s.versionId);
    expect(row.decidedBy).toBe(f.recA.userId);
    expect(row.decidedAt).toBeInstanceOf(Date);
    expect(row.autoApproved).toBe(false);
    let decisions = await decisionsOf(s.draftId);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ decision: "approve", auto: false, versionId: s.versionId, contentHash: s.hash, userId: f.recA.userId });
    let events = await decisionEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "approved", dedupeKey: `decision:${decisions[0]!.id}`, userId: f.recA.userId, mpcId: s.mpcId, inboxId: s.inboxId });
    expect(events[0]!.email).toBe(s.toEmail);
    expect(await withAgency(f.agency.id, (tx) => approvedContent(tx, s.draftId))).not.toBeNull();

    // A second approve on the same screen (another tab) is not a second decision.
    expect(await asMember(f.recA, () => approveDraft(s.draftId, s.hash))).toEqual({ ok: false, error: NOT_WAITING });
    expect(await decisionsOf(s.draftId)).toHaveLength(1);

    // An Ask RGE edit lands after approval: the draft is pending again and nothing is approved.
    const next = await edit(s);
    row = await draftRow(s.draftId);
    expect(row.status).toBe("pending");
    expect(row.approvedVersionId).toBeNull();
    expect(row.currentVersionId).toBe(next.versionId);
    expect(await withAgency(f.agency.id, (tx) => approvedContent(tx, s.draftId))).toBeNull();

    // The stale screen still carries the old hash: refused, nothing recorded.
    expect(await asMember(f.recA, () => approveDraft(s.draftId, s.hash))).toEqual({ ok: false, error: DRAFT_CHANGED });
    expect((await draftRow(s.draftId)).status).toBe("pending");
    expect(await decisionsOf(s.draftId)).toHaveLength(1);
    expect(await decisionEvents()).toHaveLength(1);

    // The new version, reviewed, approves.
    expect(await asMember(f.recA, () => approveDraft(s.draftId, next.hash))).toEqual({ ok: true });
    row = await draftRow(s.draftId);
    expect(row.status).toBe("approved");
    expect(row.approvedVersionId).toBe(next.versionId);
    decisions = await decisionsOf(s.draftId);
    expect(decisions.map((d) => [d.decision, d.versionId, d.contentHash])).toEqual([
      ["approve", s.versionId, s.hash],
      ["approve", next.versionId, next.hash],
    ]);
    events = await decisionEvents();
    expect(events.map((e) => e.dedupeKey).sort()).toEqual(decisions.map((d) => `decision:${d.id}`).sort());
  });

  test("a stored hash that no longer matches the stored content is refused even when the client sends it", async () => {
    const s = await seedDraft(f.recA);
    // Corrupt the stored content under the hash (only possible outside rge_app).
    await asOwner(db, (tx) => tx.update(draftVersions).set({ body: "Hi Pat,\n\nTampered." }).where(eq(draftVersions.id, s.versionId)));
    expect(await asMember(f.recA, () => approveDraft(s.draftId, s.hash))).toEqual({ ok: false, error: DRAFT_CHANGED });
    expect((await draftRow(s.draftId)).status).toBe("pending");
    expect(await decisionsOf(s.draftId)).toHaveLength(0);
  });

  test("a flagged draft can be approved individually; held, queued and denied drafts cannot", async () => {
    const flagged = await seedDraft(f.recA, { flagged: true });
    expect(await asMember(f.recA, () => approveDraft(flagged.draftId, flagged.hash))).toEqual({ ok: true });
    expect((await draftRow(flagged.draftId)).status).toBe("approved");

    const held = await seedDraft(f.recA, { status: "held" });
    expect(await asMember(f.recA, () => approveDraft(held.draftId, held.hash))).toEqual({ ok: false, error: NOT_WAITING });
    expect((await draftRow(held.draftId)).status).toBe("held");

    const denied = await seedDraft(f.recA);
    expect((await asMember(f.recA, () => denyDraft(denied.draftId))).ok).toBe(true);
    expect(await asMember(f.recA, () => approveDraft(denied.draftId, denied.hash))).toEqual({ ok: false, error: NOT_WAITING });
    expect((await draftRow(denied.draftId)).status).toBe("denied");
  });

  test("malformed and unknown ids fail", async () => {
    expect((await asMember(f.recA, () => approveDraft("nope", "x"))).ok).toBe(false);
    expect((await asMember(f.recA, () => approveDraft("00000000-0000-4000-8000-000000000000", "x"))).ok).toBe(false);
  });
});

describe("denyDraft", () => {
  test("deny from pending or approved records the decision and a ledger event", async () => {
    const p = await seedDraft(f.recA);
    expect(await asMember(f.recA, () => denyDraft(p.draftId))).toEqual({ ok: true });
    let row = await draftRow(p.draftId);
    expect(row.status).toBe("denied");
    expect(row.approvedVersionId).toBeNull();
    expect(row.decidedBy).toBe(f.recA.userId);
    const d1 = await decisionsOf(p.draftId);
    expect(d1).toHaveLength(1);
    expect(d1[0]).toMatchObject({ decision: "deny", versionId: p.versionId, contentHash: p.hash });

    const a = await seedDraft(f.recA);
    expect((await asMember(f.recA, () => approveDraft(a.draftId, a.hash))).ok).toBe(true);
    expect(await asMember(f.recA, () => denyDraft(a.draftId))).toEqual({ ok: true });
    row = await draftRow(a.draftId);
    expect(row.status).toBe("denied");
    expect(row.approvedVersionId).toBeNull();
    expect(row.autoApproved).toBe(false);
    expect(await withAgency(f.agency.id, (tx) => approvedContent(tx, a.draftId))).toBeNull();

    const events = await decisionEvents();
    expect(events.map((e) => e.type).sort()).toEqual(["approved", "denied", "denied"]);
    const all = [...d1, ...(await decisionsOf(a.draftId))];
    expect(events.map((e) => e.dedupeKey).sort()).toEqual(all.map((d) => `decision:${d.id}`).sort());

    // A second deny is not a second decision.
    expect(await asMember(f.recA, () => denyDraft(p.draftId))).toEqual({ ok: false, error: NOT_WAITING });
    expect(await decisionsOf(p.draftId)).toHaveLength(1);
  });
});

describe("permissions", () => {
  test("only the MPC owner can decide, even an Owner cannot approve a recruiter's draft", async () => {
    const s = await seedDraft(f.recA);
    const held = await seedDraft(f.recA, { status: "held" });
    for (const m of [f.owner, f.admin, f.recB]) {
      expect((await asMember(m, () => approveDraft(s.draftId, s.hash))).ok).toBe(false);
      expect((await asMember(m, () => denyDraft(s.draftId))).ok).toBe(false);
      expect((await asMember(m, () => undoDecision(s.draftId))).ok).toBe(false);
      expect((await asMember(m, () => retryHeld(held.draftId))).ok).toBe(false);
      expect(await asMember(m, () => approveAll([{ draftId: s.draftId, hash: s.hash }]))).toEqual({ ok: true, approved: 0, skipped: 1 });
      expect(await asMember(m, () => denyAll([s.draftId], true))).toEqual({ ok: true, denied: 0, skipped: 1 });
    }
    expect((await draftRow(s.draftId)).status).toBe("pending");
    expect((await draftRow(held.draftId)).status).toBe("held");
    expect(await decisionsOf(s.draftId)).toHaveLength(0);
    expect(await decisionEvents()).toHaveLength(0);

    expect(await asMember(f.recA, () => approveDraft(s.draftId, s.hash))).toEqual({ ok: true });
    // Once approved, the others still cannot deny or undo it.
    for (const m of [f.owner, f.admin, f.recB]) {
      expect((await asMember(m, () => denyDraft(s.draftId))).ok).toBe(false);
      expect((await asMember(m, () => undoDecision(s.draftId))).ok).toBe(false);
    }
    expect((await draftRow(s.draftId)).status).toBe("approved");
  });
});

describe("undoDecision", () => {
  test("undo returns a denied or approved draft to pending and records undo", async () => {
    const a = await seedDraft(f.recA);
    expect((await asMember(f.recA, () => approveDraft(a.draftId, a.hash))).ok).toBe(true);
    expect(await asMember(f.recA, () => undoDecision(a.draftId))).toEqual({ ok: true });
    let row = await draftRow(a.draftId);
    expect(row.status).toBe("pending");
    expect(row.approvedVersionId).toBeNull();
    expect(row.decidedAt).toBeNull();
    expect(row.decidedBy).toBeNull();
    expect(row.autoApproved).toBe(false);
    expect(await withAgency(f.agency.id, (tx) => approvedContent(tx, a.draftId))).toBeNull();
    let decisions = await decisionsOf(a.draftId);
    expect(decisions.map((d) => d.decision)).toEqual(["approve", "undo"]);
    expect(decisions[1]).toMatchObject({ versionId: a.versionId, contentHash: a.hash, userId: f.recA.userId });

    const d = await seedDraft(f.recA);
    expect((await asMember(f.recA, () => denyDraft(d.draftId))).ok).toBe(true);
    expect(await asMember(f.recA, () => undoDecision(d.draftId))).toEqual({ ok: true });
    row = await draftRow(d.draftId);
    expect(row.status).toBe("pending");
    expect(row.decidedAt).toBeNull();
    decisions = await decisionsOf(d.draftId);
    expect(decisions.map((x) => x.decision)).toEqual(["deny", "undo"]);

    // Undo writes no ledger event (the ledger has no undo type).
    expect((await decisionEvents()).map((e) => e.type).sort()).toEqual(["approved", "denied"]);

    // A pending draft has nothing to undo.
    expect((await asMember(f.recA, () => undoDecision(d.draftId))).ok).toBe(false);
    expect(await decisionsOf(d.draftId)).toHaveLength(2);

    // After undo it can be decided again.
    expect(await asMember(f.recA, () => approveDraft(a.draftId, a.hash))).toEqual({ ok: true });
    expect((await draftRow(a.draftId)).status).toBe("approved");
  });

  test("undo of an auto approval clears the auto flag", async () => {
    const a = await seedDraft(f.recA);
    await asOwner(db, (tx) =>
      tx.update(drafts).set({ status: "approved", approvedVersionId: a.versionId, autoApproved: true, decidedAt: new Date(), decidedBy: f.recA.userId }).where(eq(drafts.id, a.draftId)),
    );
    expect(await asMember(f.recA, () => undoDecision(a.draftId))).toEqual({ ok: true });
    const row = await draftRow(a.draftId);
    expect(row).toMatchObject({ status: "pending", approvedVersionId: null, autoApproved: false, decidedAt: null, decidedBy: null });
  });
});

describe("approveAll", () => {
  test("approveAll approves only listed clean pending drafts whose hash still matches", async () => {
    const clean = await seedDraft(f.recA);
    const flagged = await seedDraft(f.recA, { flagged: true });
    const edited = await seedDraft(f.recA);
    const other = await seedDraft(f.recB);
    // Arrives after the feed loaded: not listed, must stay pending.
    const unlisted = await seedDraft(f.recA);
    // The listed draft was edited after the feed loaded; the list still carries the old hash.
    await edit(edited);

    const r = await asMember(f.recA, () =>
      approveAll([
        { draftId: clean.draftId, hash: clean.hash },
        { draftId: flagged.draftId, hash: flagged.hash },
        { draftId: edited.draftId, hash: edited.hash },
        { draftId: other.draftId, hash: other.hash },
      ]),
    );
    expect(r).toEqual({ ok: true, approved: 1, skipped: 3 });

    const cleanRow = await draftRow(clean.draftId);
    expect(cleanRow.status).toBe("approved");
    expect(cleanRow.approvedVersionId).toBe(clean.versionId);
    for (const s of [flagged, edited, other, unlisted]) {
      const row = await draftRow(s.draftId);
      expect(row.status).toBe("pending");
      expect(row.approvedVersionId).toBeNull();
      expect(await decisionsOf(s.draftId)).toHaveLength(0);
    }
    const decisions = await decisionsOf(clean.draftId);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ decision: "approve", versionId: clean.versionId, contentHash: clean.hash, auto: false });
    const events = await decisionEvents();
    expect(events).toHaveLength(1);
    expect(events[0]!.dedupeKey).toBe(`decision:${decisions[0]!.id}`);
  });

  test("approveAll skips duplicates, bad ids and decided drafts, and refuses more than 200 items", async () => {
    const s = await seedDraft(f.recA);
    const r = await asMember(f.recA, () =>
      approveAll([
        { draftId: s.draftId, hash: s.hash },
        { draftId: s.draftId, hash: s.hash },
        { draftId: "nope", hash: s.hash },
        { draftId: "00000000-0000-4000-8000-000000000000", hash: s.hash },
      ]),
    );
    expect(r).toEqual({ ok: true, approved: 1, skipped: 3 });
    expect(await decisionsOf(s.draftId)).toHaveLength(1);
    expect(await asMember(f.recA, () => approveAll([{ draftId: s.draftId, hash: s.hash }]))).toEqual({ ok: true, approved: 0, skipped: 1 });

    const many = Array.from({ length: 201 }, () => ({ draftId: s.draftId, hash: s.hash }));
    expect((await asMember(f.recA, () => approveAll(many))).ok).toBe(false);
    expect(await asMember(f.recA, () => approveAll([]))).toEqual({ ok: true, approved: 0, skipped: 0 });
  });
});

describe("denyAll", () => {
  test("denyAll requires confirmed", async () => {
    const clean = await seedDraft(f.recA);
    const flagged = await seedDraft(f.recA, { flagged: true });
    const other = await seedDraft(f.recB);
    const held = await seedDraft(f.recA, { status: "held" });

    const unconfirmed = await asMember(f.recA, () => denyAll([clean.draftId], false as unknown as true));
    expect(unconfirmed.ok).toBe(false);
    expect((await draftRow(clean.draftId)).status).toBe("pending");
    expect(await decisionsOf(clean.draftId)).toHaveLength(0);

    const r = await asMember(f.recA, () => denyAll([clean.draftId, flagged.draftId, other.draftId, held.draftId], true));
    expect(r).toEqual({ ok: true, denied: 2, skipped: 2 });
    expect((await draftRow(clean.draftId)).status).toBe("denied");
    expect((await draftRow(flagged.draftId)).status).toBe("denied");
    expect((await draftRow(other.draftId)).status).toBe("pending");
    expect((await draftRow(held.draftId)).status).toBe("held");
    const events = await decisionEvents();
    expect(events.map((e) => e.type)).toEqual(["denied", "denied"]);

    const many = Array.from({ length: 201 }, () => clean.draftId);
    expect((await asMember(f.recA, () => denyAll(many, true))).ok).toBe(false);
  });
});

describe("retryHeld", () => {
  test("a held draft returns to queued with attempts reset; other states are refused", async () => {
    const held = await seedDraft(f.recA, { status: "held" });
    await asOwner(db, (tx) =>
      tx.update(drafts).set({ leasedUntil: new Date(), nextAttemptAt: new Date() }).where(eq(drafts.id, held.draftId)),
    );
    expect(await asMember(f.recA, () => retryHeld(held.draftId))).toEqual({ ok: true });
    const row = await draftRow(held.draftId);
    expect(row).toMatchObject({ status: "queued", attempts: 0, heldReason: null, leasedUntil: null, nextAttemptAt: null });

    const pending = await seedDraft(f.recA);
    expect((await asMember(f.recA, () => retryHeld(pending.draftId))).ok).toBe(false);
    expect((await draftRow(pending.draftId)).status).toBe("pending");
  });
});

describe("setMpcApprovalMode", () => {
  test("setMpcApprovalMode to auto requires the warning confirmation", async () => {
    const s = await seedDraft(f.recA);
    const mode = async () => (await asOwner(db, (tx) => tx.select().from(mpcs).where(eq(mpcs.id, s.mpcId))))[0]!.approvalMode;

    expect(await asMember(f.recA, () => setMpcApprovalMode(s.mpcId, "auto", false))).toEqual({ ok: false, error: APPROVAL_AUTO_WARNING });
    expect(await mode()).toBeNull();
    expect(await asMember(f.recA, () => setMpcApprovalMode(s.mpcId, "auto", true))).toEqual({ ok: true });
    expect(await mode()).toBe("auto");
    expect(await asMember(f.recA, () => setMpcApprovalMode(s.mpcId, "manual", false))).toEqual({ ok: true });
    expect(await mode()).toBe("manual");
    expect(await asMember(f.recA, () => setMpcApprovalMode(s.mpcId, null, false))).toEqual({ ok: true });
    expect(await mode()).toBeNull();

    // A teammate cannot change it; a bad mode is refused.
    expect((await asMember(f.recB, () => setMpcApprovalMode(s.mpcId, "auto", true))).ok).toBe(false);
    expect((await asMember(f.recA, () => setMpcApprovalMode(s.mpcId, "always" as "auto", true))).ok).toBe(false);
    expect(await mode()).toBeNull();
  });
});

describe("approve-time re-check", () => {
  test("a never-say phrase added after drafting refuses the approval and holds the draft; approveAll skips it", async () => {
    const one = await seedDraft(f.recA);
    const two = await seedDraft(f.recA);
    const fine = await seedDraft(f.recA);
    // The recruiter adds a never-say phrase that the pending drafts already contain.
    await asOwner(db, (tx) =>
      tx.insert(mpcRestrictions).values([
        { agencyId: f.agency.id, mpcId: one.mpcId, kind: "never_say", value: "jury trials" },
        { agencyId: f.agency.id, mpcId: two.mpcId, kind: "never_say", value: "jury trials" },
      ]),
    );

    const r = await asMember(f.recA, () => approveDraft(one.draftId, one.hash));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/restricted term: jury trials/);
    let row = await draftRow(one.draftId);
    expect(row.status).toBe("held");
    expect(row.heldReason).toMatch(/restricted term: jury trials/);
    expect(row.approvedVersionId).toBeNull();
    expect(await decisionsOf(one.draftId)).toHaveLength(0);

    const all = await asMember(f.recA, () =>
      approveAll([
        { draftId: two.draftId, hash: two.hash },
        { draftId: fine.draftId, hash: fine.hash },
      ]),
    );
    expect(all).toEqual({ ok: true, approved: 1, skipped: 1 });
    row = await draftRow(two.draftId);
    expect(row.status).toBe("held");
    expect(row.heldReason).toMatch(/restricted term: jury trials/);
    expect(await decisionsOf(two.draftId)).toHaveLength(0);
    expect((await draftRow(fine.draftId)).status).toBe("approved");
    expect((await decisionEvents()).map((e) => e.type)).toEqual(["approved"]);
  });

  test("Retry after an approve-time hold redrafts the draft instead of dropping it", async () => {
    const s = await seedDraft(f.recA);
    await asOwner(db, (tx) => tx.insert(mpcRestrictions).values({ agencyId: f.agency.id, mpcId: s.mpcId, kind: "never_say", value: "jury trials" }));
    expect((await asMember(f.recA, () => approveDraft(s.draftId, s.hash))).ok).toBe(false);
    expect((await draftRow(s.draftId)).status).toBe("held");
    const prospectStatus = async () => (await asOwner(db, (tx) => tx.select().from(prospects).where(eq(prospects.id, s.prospectId))))[0]!.status;
    expect(await prospectStatus()).toBe("open");

    expect(await asMember(f.recA, () => retryHeld(s.draftId))).toEqual({ ok: true });
    const generate = (async (args: Parameters<GenerateFn>[0]) => {
      if (args.model === MODELS.bulk) return { implies: false };
      return {
        background: "commercial litigation and trial",
        bullets: [
          { position: 1, factId: s.parts.bullets[0]!.factId, text: "Six years of commercial litigation" },
          { position: 2, factId: s.parts.bullets[1]!.factId, text: "First-chaired four trials to verdict" },
          { position: 3, factId: s.parts.bullets[2]!.factId, text: "Argued appeals before the state supreme court" },
        ],
        swap: null,
      };
    }) as GenerateFn;
    await runDraftingTick(Date.now() + 600_000, { generate, now: () => new Date() });

    const row = await draftRow(s.draftId);
    expect(row.status).toBe("pending");
    expect(row.currentVersionId).not.toBe(s.versionId);
    const vs = await asOwner(db, (tx) => tx.select().from(draftVersions).where(eq(draftVersions.draftId, s.draftId)));
    expect(vs).toHaveLength(2);
    expect(vs.find((v) => v.id === row.currentVersionId)!.body).not.toContain("jury trials");
    expect(await prospectStatus()).toBe("drafted");
  });

  test("a fact made interview only after drafting refuses the approval", async () => {
    const s = await seedDraft(f.recA);
    await asOwner(db, (tx) => tx.update(mpcFacts).set({ status: "interview_only" }).where(eq(mpcFacts.id, s.parts.bullets[1]!.factId)));
    const r = await asMember(f.recA, () => approveDraft(s.draftId, s.hash));
    expect(r).toEqual({ ok: false, error: "A bullet points at a fact that is not usable." });
    expect((await draftRow(s.draftId)).status).toBe("held");
  });
});

describe("removed or placed MPC", () => {
  test("drafts of a removed or placed MPC cannot be approved, singly or in bulk", async () => {
    const removed = await seedDraft(f.recA);
    const placed = await seedDraft(f.recA);
    const active = await seedDraft(f.recA);
    await asOwner(db, async (tx) => {
      await tx.update(mpcs).set({ status: "removed" }).where(eq(mpcs.id, removed.mpcId));
      await tx.update(mpcs).set({ status: "placed" }).where(eq(mpcs.id, placed.mpcId));
    });
    expect(await asMember(f.recA, () => approveDraft(removed.draftId, removed.hash))).toEqual({ ok: false, error: MPC_INACTIVE });
    expect(await asMember(f.recA, () => approveDraft(placed.draftId, placed.hash))).toEqual({ ok: false, error: MPC_INACTIVE });
    const all = await asMember(f.recA, () =>
      approveAll([removed, placed, active].map((s) => ({ draftId: s.draftId, hash: s.hash }))),
    );
    expect(all).toEqual({ ok: true, approved: 1, skipped: 2 });
    expect((await draftRow(removed.draftId)).status).toBe("pending");
    expect((await draftRow(placed.draftId)).status).toBe("pending");
    expect((await draftRow(active.draftId)).status).toBe("approved");
  });
});

describe("auto approval belongs to the MPC owner", () => {
  test("an Owner or Admin who can edit the MPC cannot turn on Auto; manual and default still work", async () => {
    const s = await seedDraft(f.recA);
    const mode = async () => (await asOwner(db, (tx) => tx.select().from(mpcs).where(eq(mpcs.id, s.mpcId))))[0]!.approvalMode;
    for (const m of [f.owner, f.admin]) {
      expect(await asMember(m, () => setMpcApprovalMode(s.mpcId, "auto", true))).toEqual({ ok: false, error: AUTO_OWNER_ONLY });
      expect(await asMember(m, () => setMpcApprovalMode(s.mpcId, "auto", false))).toEqual({ ok: false, error: AUTO_OWNER_ONLY });
    }
    expect(await mode()).toBeNull();
    expect(await asMember(f.admin, () => setMpcApprovalMode(s.mpcId, "manual", false))).toEqual({ ok: true });
    expect(await mode()).toBe("manual");
    expect(await asMember(f.owner, () => setMpcApprovalMode(s.mpcId, null, false))).toEqual({ ok: true });
    expect(await mode()).toBeNull();
  });
});

describe("owner changes move the MPC's drafts", () => {
  const queuedShape = {
    status: "queued",
    approvedVersionId: null,
    autoApproved: false,
    decidedAt: null,
    decidedBy: null,
    attempts: 0,
    heldReason: null,
    leasedUntil: null,
    nextAttemptAt: null,
  };

  /** Four drafts on one MPC of recA: pending, approved, denied and held. */
  async function fourDrafts() {
    const pending = await seedDraft(f.recA);
    const approved = await seedDraft(f.recA);
    const denied = await seedDraft(f.recA);
    const held = await seedDraft(f.recA, { status: "held" });
    expect((await asMember(f.recA, () => approveDraft(approved.draftId, approved.hash))).ok).toBe(true);
    expect((await asMember(f.recA, () => denyDraft(denied.draftId))).ok).toBe(true);
    // Put them all on one MPC so one reassign moves them together.
    await asOwner(db, async (tx) => {
      for (const s of [approved, denied, held]) {
        await tx.update(prospects).set({ mpcId: pending.mpcId }).where(eq(prospects.id, s.prospectId));
        await tx.update(drafts).set({ mpcId: pending.mpcId }).where(eq(drafts.id, s.draftId));
      }
    });
    return { pending, approved, denied, held, mpcId: pending.mpcId };
  }

  async function expectMoved(d: Awaited<ReturnType<typeof fourDrafts>>, to: string, actor: string) {
    for (const s of [d.pending, d.approved]) {
      const row = await draftRow(s.draftId);
      expect(row).toMatchObject({ ...queuedShape, ownerUserId: to });
      const [p] = await asOwner(db, (tx) => tx.select().from(prospects).where(eq(prospects.id, s.prospectId)));
      expect(p!.status).toBe("open");
    }
    expect(await draftRow(d.denied.draftId)).toMatchObject({ status: "denied", ownerUserId: to });
    expect(await draftRow(d.held.draftId)).toMatchObject({ status: "held", ownerUserId: to });
    const decisions = await decisionsOf(d.approved.draftId);
    expect(decisions.map((x) => x.decision)).toEqual(["approve", "undo"]);
    expect(decisions[1]).toMatchObject({ userId: actor, versionId: d.approved.versionId, contentHash: d.approved.hash, auto: false });
    expect((await decisionsOf(d.pending.draftId)).map((x) => x.decision)).toEqual([]);
    expect(await withAgency(f.agency.id, (tx) => approvedContent(tx, d.approved.draftId))).toBeNull();
  }

  test("reassignMpc hands the drafts to the new owner and sends pending and approved ones back to the queue", async () => {
    const d = await fourDrafts();
    expect(await asMember(f.admin, () => reassignMpc(d.mpcId, f.recB.userId))).toEqual({ ok: true });
    await expectMoved(d, f.recB.userId, f.admin.userId);
  });

  test("removeMember hands the removed recruiter's drafts to the Owner the same way", async () => {
    setTeamClerk({
      inviteToOrganization: vi.fn(async () => {}),
      removeFromOrganization: vi.fn(async () => {}),
      updateMembershipRole: vi.fn(async () => {}),
    } as unknown as TeamClerk);
    try {
      const d = await fourDrafts();
      const [membership] = await asOwner(db, (tx) =>
        tx.select({ id: memberships.id }).from(memberships).where(eq(memberships.userId, f.recA.userId)),
      );
      expect(await asMember(f.admin, () => removeMember(membership!.id))).toEqual({ ok: true });
      await expectMoved(d, f.owner.userId, f.admin.userId);
    } finally {
      setTeamClerk(undefined);
    }
  });
});
