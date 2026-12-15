import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { draftVersions, drafts, mpcRestrictions } from "@/db/schema";
import type { GuardContext } from "./guard";
import type { DraftContent, DraftKind, DraftParts } from "./types";

/**
 * Shared loaders and builders for drafting, the approval actions and Ask RGE. Not a "use server"
 * module: nothing here is callable from the client.
 */

export type DraftRow = typeof drafts.$inferSelect;
export type VersionRow = typeof draftVersions.$inferSelect;

/** The email content stored on a version. */
export function versionContent(v: VersionRow): DraftContent {
  return {
    inboxId: v.inboxId,
    toEmail: v.toEmail,
    subject: v.subject,
    body: v.body,
    signatureHtml: v.signatureHtml,
    postalAddress: v.postalAddress,
    optOut: v.optOut,
  };
}

/** The background and bullets stored on a version. */
export function versionParts(v: VersionRow): DraftParts {
  const bullets = Array.isArray(v.bullets) ? (v.bullets as { factId: string; text: string }[]) : [];
  return { background: v.background, bullets: bullets.map((b) => ({ factId: b.factId, text: b.text })) };
}

/** Locks the draft row for the rest of the transaction. */
export async function lockDraft(tx: Tx, draftId: string): Promise<DraftRow | undefined> {
  const [d] = await tx.select().from(drafts).where(eq(drafts.id, draftId)).for("update");
  return d;
}

/** The draft's current version, or undefined. */
export async function currentVersion(tx: Tx, d: DraftRow): Promise<VersionRow | undefined> {
  if (!d.currentVersionId) return undefined;
  const [v] = await tx
    .select()
    .from(draftVersions)
    .where(and(eq(draftVersions.id, d.currentVersionId), eq(draftVersions.draftId, d.id)));
  return v;
}

/** The MPC's never-say and confidential terms. */
export async function restrictedTerms(tx: Tx, mpcId: string): Promise<string[]> {
  return (
    await tx
      .select({ value: mpcRestrictions.value })
      .from(mpcRestrictions)
      .where(and(eq(mpcRestrictions.mpcId, mpcId), inArray(mpcRestrictions.kind, ["never_say", "confidential"])))
  ).map((r) => r.value);
}

/** The draft guard's context for one draft. `facts` must hold usable and confirmed facts only. */
export function guardContextFor(i: {
  template: string;
  firstName: string;
  location: string;
  headlineRole: string;
  kind: DraftKind;
  subject: string;
  facts: { id: string; text: string }[];
  restricted: string[];
  companyDomains: string[];
  whyCompany: string;
  whyPerson: string | null;
}): GuardContext {
  return {
    template: i.template,
    firstName: i.firstName,
    location: i.location,
    roleType: i.headlineRole,
    kind: i.kind,
    expectedSubject: i.subject,
    facts: new Map(i.facts.map((f) => [f.id, f.text])),
    restricted: i.restricted,
    companyDomains: i.companyDomains,
    forbiddenText: [i.whyCompany, i.whyPerson ?? ""],
  };
}
