import { and, eq, notInArray, sql } from "drizzle-orm";
import { companies, contacts, draftVersions, drafts, mpcs, postings, prospects, type EmailTier } from "@/db/schema";
import { withAgency } from "@/db/with-agency";
import type { Member } from "@/lib/auth";
import { mpcTitle } from "@/lib/mpc/schema";
import { CODE_TEXT } from "@/lib/research/types";
import { localDate } from "@/lib/research/run";
import { getSettings } from "@/lib/settings/get";
import { draftingBlocked } from "./blocked";
import { emailHtml } from "./content";
import { versionContent } from "./draft-data";
import type { DraftContent } from "./types";

/**
 * Views for the approval feed. Every reader takes the signed-in member and shows only their own
 * drafts. Drafts of a removed or placed MPC are never shown or counted: they cannot be approved.
 */

const GONE_MPC = ["removed", "placed"] as const;

export type FeedFilter = "all" | "flagged" | "advertised" | "speculative";

export type FeedCard = {
  draftId: string;
  versionId: string;
  hash: string;
  status: "pending" | "approved" | "denied";
  kind: "advertised" | "speculative";
  flagged: boolean;
  flags: string[];
  infos: string[];
  runDate: string;
  mpcId: string;
  mpcHeadline: string;
  companyName: string;
  contactName: string | null;
  contactTitle: string | null;
  content: DraftContent;
  html: string;
  whyCompany: string;
  whyPerson: string | null;
  postingUrl: string | null;
  emailTier: EmailTier | null;
  score: number;
  checksPassed: string[];
  decidedAt: Date | null;
  autoApproved: boolean;
  noConsent: boolean;
};

export type FeedView = {
  today: string;
  cards: FeedCard[];
  held: { draftId: string; companyName: string; reason: string }[];
  counts: { pending: number; clean: number; flagged: number; deniedToday: number; approvedToday: number };
  blocked: string | null;
};

/** The spec's check names, as shown in the More panel. Every draft in the feed has passed all of them. */
export const CHECKS_PASSED = [
  "Company exclusions",
  "Repeat contact",
  "Decline history",
  "Hard filters",
  "Decision maker",
  "Work email",
  "Draft guard",
];

const text = (code: string): string => (CODE_TEXT as Record<string, string>)[code] ?? code;
const safeUrl = (url: string | null): string | null => (url && /^https:\/\//i.test(url) ? url : null);
// Longer than the widest time zone offset plus a day, so the coarse SQL bound never drops a same-day decision.
const DECIDED_WINDOW_MS = 48 * 60 * 60 * 1000;

/** The member's approval feed. Counts ignore the filter; cards and the held list do not depend on it except cards. */
export async function approvalFeed(member: Member, filter: FeedFilter, now: Date = new Date()): Promise<FeedView> {
  const settings = await getSettings(member.agencyId);
  const today = localDate(now, settings.timeZone);
  return withAgency(member.agencyId, async (tx) => {
    const rows = await tx
      .select({
        draft: drafts,
        version: draftVersions,
        mpcHeadline: mpcs.headlineRole,
        companyName: companies.name,
        contactName: contacts.name,
        contactTitle: contacts.title,
        whyCompany: prospects.whyCompany,
        whyPerson: prospects.whyPerson,
        scoreTotal: prospects.scoreTotal,
        emailTier: prospects.emailTier,
        postingUrl: postings.url,
      })
      .from(drafts)
      .innerJoin(mpcs, eq(mpcs.id, drafts.mpcId))
      .innerJoin(companies, eq(companies.id, drafts.companyId))
      .innerJoin(prospects, eq(prospects.id, drafts.prospectId))
      .leftJoin(contacts, eq(contacts.id, drafts.contactId))
      .leftJoin(postings, eq(postings.id, prospects.postingId))
      .leftJoin(draftVersions, eq(draftVersions.id, drafts.currentVersionId))
      .where(
        and(
          eq(drafts.ownerUserId, member.userId),
          notInArray(mpcs.status, [...GONE_MPC]),
          sql`(${drafts.status} IN ('pending', 'held') OR (${drafts.status} IN ('approved', 'denied') AND ${drafts.decidedAt} >= ${new Date(now.getTime() - DECIDED_WINDOW_MS)}))`,
        ),
      );

    const held: FeedView["held"] = [];
    const listed: { card: FeedCard; score: number; createdAt: Date }[] = [];
    const counts = { pending: 0, clean: 0, flagged: 0, deniedToday: 0, approvedToday: 0 };
    for (const r of rows) {
      const d = r.draft;
      if (d.status === "held") {
        held.push({ draftId: d.id, companyName: r.companyName, reason: d.heldReason ?? "" });
        continue;
      }
      if (!r.version) continue;
      const decidedToday = d.decidedAt !== null && localDate(d.decidedAt, settings.timeZone) === today;
      if (d.status === "pending") {
        counts.pending += 1;
        if (d.flagged) counts.flagged += 1;
        else counts.clean += 1;
      } else if (!decidedToday) {
        continue;
      } else if (d.status === "approved") counts.approvedToday += 1;
      else if (d.status === "denied") counts.deniedToday += 1;
      if (d.status !== "pending" && d.status !== "approved" && d.status !== "denied") continue;
      if (filter === "flagged" && !d.flagged) continue;
      if ((filter === "advertised" || filter === "speculative") && d.kind !== filter) continue;
      const content = versionContent(r.version);
      listed.push({
        score: r.scoreTotal ?? 0,
        createdAt: d.createdAt,
        card: {
          draftId: d.id,
          versionId: r.version.id,
          hash: r.version.contentHash,
          status: d.status,
          kind: d.kind,
          flagged: d.flagged,
          flags: d.flagCodes.map(text),
          infos: d.infoCodes.map(text),
          runDate: d.runDate,
          mpcId: d.mpcId,
          mpcHeadline: mpcTitle(r.mpcHeadline),
          companyName: r.companyName,
          contactName: r.contactName,
          contactTitle: r.contactTitle,
          content,
          html: emailHtml(content),
          whyCompany: r.whyCompany,
          whyPerson: r.whyPerson,
          postingUrl: safeUrl(r.postingUrl),
          emailTier: r.emailTier,
          score: r.scoreTotal ?? 0,
          checksPassed: CHECKS_PASSED,
          decidedAt: d.decidedAt,
          autoApproved: d.autoApproved,
          noConsent: d.flagCodes.includes("no_consent"),
        },
      });
    }
    listed.sort(
      (x, y) =>
        Number(y.card.flagged) - Number(x.card.flagged) ||
        Number(x.card.kind === "speculative") - Number(y.card.kind === "speculative") ||
        y.score - x.score ||
        x.createdAt.getTime() - y.createdAt.getTime(),
    );
    held.sort((x, y) => x.companyName.localeCompare(y.companyName));
    return { today, cards: listed.map((l) => l.card), held, counts, blocked: draftingBlocked(settings) };
  });
}

/** Pending drafts waiting on the member, for the nav badge. */
export async function pendingCount(member: Member): Promise<number> {
  return withAgency(member.agencyId, async (tx) => {
    const [row] = await tx
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(drafts)
      .innerJoin(mpcs, eq(mpcs.id, drafts.mpcId))
      .where(and(eq(drafts.ownerUserId, member.userId), eq(drafts.status, "pending"), notInArray(mpcs.status, [...GONE_MPC])));
    return row?.n ?? 0;
  });
}

/** Pending drafts across the whole agency, for the Campaign health strip. */
export async function agencyPendingCount(member: Member): Promise<number> {
  return withAgency(member.agencyId, async (tx) => {
    const [row] = await tx
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(drafts)
      .innerJoin(mpcs, eq(mpcs.id, drafts.mpcId))
      .where(and(eq(drafts.status, "pending"), notInArray(mpcs.status, [...GONE_MPC])));
    return row?.n ?? 0;
  });
}
