import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { companies, companyDomains, firmUniverse, prospects, researchRuns } from "@/db/schema";
import type { CompanyProfile } from "./discover";

const MAX_SEGMENTS = 20;
const MAX_REVISIT = 20;
/** The avoid list sent to discovery holds at most this many companies, most recent first. */
export const MAX_AVOID = 150;

/** Lower case, punctuation becomes spaces, spaces collapse. */
function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * A segment is one specialty in one region, for example "litigation|phoenix az". The region is
 * the MPC's location and each target city. With no specialty tags the specialty is "general".
 */
export function segmentsFor(mpc: { specialtyTags: string[]; location: string; targetCities: string[] }): string[] {
  const tags = [...new Set(mpc.specialtyTags.map(slug).filter(Boolean))];
  if (tags.length === 0) tags.push("general");
  const regions = [...new Set([mpc.location, ...mpc.targetCities].map(slug).filter(Boolean))];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    for (const region of regions) {
      const key = `${tag}|${region}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(key);
      if (out.length >= MAX_SEGMENTS) return out;
    }
  }
  return out;
}

export type KnownFirms = {
  avoid: { name: string; domain: string; reason: string }[];
  revisit: { name: string; domain: string; profile: CompanyProfile | null }[];
};

/**
 * What the agency already knows about these segments. `avoid` holds companies rejected in them
 * plus companies already prospected for this MPC, at most MAX_AVOID, most recent first. A prospect
 * from a preview run, or one left in Needs research (fit unestablished, posting gone, no verified
 * email and the like), does not count as prospected, so the company can be researched again.
 * `revisit` holds up to 20 companies considered in them and not yet prospected for this MPC.
 * tx must come from withAgency.
 */
export async function loadKnownFirms(tx: Tx, mpcId: string, segments: string[]): Promise<KnownFirms> {
  if (segments.length === 0) return { avoid: [], revisit: [] };
  const domainOf = sql<string | null>`(select min(${companyDomains.domain}) from ${companyDomains} where ${companyDomains.companyId} = ${companies.id})`;

  const prospected = await tx
    .select({ name: companies.name, domain: domainOf, companyId: companies.id, at: prospects.createdAt })
    .from(prospects)
    .innerJoin(companies, eq(companies.id, prospects.companyId))
    .innerJoin(researchRuns, eq(researchRuns.id, prospects.runId))
    .where(and(eq(prospects.mpcId, mpcId), ne(researchRuns.kind, "preview"), ne(prospects.bucket, "needs_research")))
    .orderBy(desc(prospects.createdAt));
  const prospectedIds = new Set(prospected.map((p) => p.companyId));

  const universe = await tx
    .select({
      companyId: companies.id,
      name: companies.name,
      domain: domainOf,
      profile: companies.profile,
      status: firmUniverse.status,
      reason: firmUniverse.reason,
      at: firmUniverse.updatedAt,
    })
    .from(firmUniverse)
    .innerJoin(companies, eq(companies.id, firmUniverse.companyId))
    .where(inArray(firmUniverse.segment, segments))
    .orderBy(asc(companies.name));

  const avoid = new Map<string, { name: string; domain: string; reason: string; at: Date }>();
  for (const p of prospected) {
    // Rows come most recent first, so the first one seen for a company is its latest.
    if (p.domain && !avoid.has(p.companyId)) avoid.set(p.companyId, { name: p.name, domain: p.domain, reason: "already prospected for this candidate", at: p.at });
  }
  const revisit = new Map<string, { name: string; domain: string; profile: CompanyProfile | null }>();
  for (const u of universe) {
    if (!u.domain) continue;
    if (u.status === "rejected") {
      const prev = avoid.get(u.companyId);
      const at = prev && prev.at > u.at ? prev.at : u.at;
      avoid.set(u.companyId, { name: u.name, domain: u.domain, reason: u.reason ?? "rejected before", at });
    } else if (u.status === "considered" && !prospectedIds.has(u.companyId) && !avoid.has(u.companyId)) {
      if (revisit.size < MAX_REVISIT) revisit.set(u.companyId, { name: u.name, domain: u.domain, profile: (u.profile as CompanyProfile | null) ?? null });
    }
  }
  // A company rejected in one segment and considered in another stays avoided.
  for (const id of avoid.keys()) revisit.delete(id);
  const avoidList = [...avoid.values()]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, MAX_AVOID)
    .map(({ name, domain, reason }) => ({ name, domain, reason }));
  return { avoid: avoidList, revisit: [...revisit.values()] };
}
