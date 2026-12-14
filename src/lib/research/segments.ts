import { asc, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { companies, companyDomains, firmUniverse, prospects } from "@/db/schema";
import type { CompanyProfile } from "./discover";

const MAX_SEGMENTS = 20;
const MAX_REVISIT = 20;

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
 * plus companies already prospected for this MPC. `revisit` holds up to 20 companies considered
 * in them and not yet prospected for this MPC. tx must come from withAgency.
 */
export async function loadKnownFirms(tx: Tx, mpcId: string, segments: string[]): Promise<KnownFirms> {
  if (segments.length === 0) return { avoid: [], revisit: [] };
  const domainOf = sql<string | null>`(select min(${companyDomains.domain}) from ${companyDomains} where ${companyDomains.companyId} = ${companies.id})`;

  const prospected = await tx
    .select({ name: companies.name, domain: domainOf, companyId: companies.id })
    .from(prospects)
    .innerJoin(companies, eq(companies.id, prospects.companyId))
    .where(eq(prospects.mpcId, mpcId));
  const prospectedIds = new Set(prospected.map((p) => p.companyId));

  const universe = await tx
    .select({
      companyId: companies.id,
      name: companies.name,
      domain: domainOf,
      profile: companies.profile,
      status: firmUniverse.status,
      reason: firmUniverse.reason,
    })
    .from(firmUniverse)
    .innerJoin(companies, eq(companies.id, firmUniverse.companyId))
    .where(inArray(firmUniverse.segment, segments))
    .orderBy(asc(companies.name));

  const avoid = new Map<string, { name: string; domain: string; reason: string }>();
  for (const p of prospected) {
    if (p.domain) avoid.set(p.companyId, { name: p.name, domain: p.domain, reason: "already prospected for this candidate" });
  }
  const revisit = new Map<string, { name: string; domain: string; profile: CompanyProfile | null }>();
  for (const u of universe) {
    if (!u.domain) continue;
    if (u.status === "rejected") {
      avoid.set(u.companyId, { name: u.name, domain: u.domain, reason: u.reason ?? "rejected before" });
    } else if (u.status === "considered" && !prospectedIds.has(u.companyId) && !avoid.has(u.companyId)) {
      if (revisit.size < MAX_REVISIT) revisit.set(u.companyId, { name: u.name, domain: u.domain, profile: (u.profile as CompanyProfile | null) ?? null });
    }
  }
  // A company rejected in one segment and considered in another stays avoided.
  for (const id of avoid.keys()) revisit.delete(id);
  return { avoid: [...avoid.values()], revisit: [...revisit.values()] };
}
